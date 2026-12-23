import { getPostAudienceFilter } from "@hackerspub/models/post/visibility";
import type { Uuid } from "@hackerspub/models/uuid";
import DataLoader from "dataloader";
import type { UserContext } from "./builder.ts";

interface NodeVisibilityLoaders {
  readonly posts: DataLoader<Uuid, boolean>;
  readonly reactions: DataLoader<string, boolean>;
}

const visibilityLoaders = new WeakMap<UserContext, NodeVisibilityLoaders>();

/**
 * The actors whose perspective the viewer may read from: their own, and every
 * organization that accepted them.  Root `node` lookups have no
 * `actingAccountId`, yet clients use them to refetch posts they first loaded
 * from an organization's perspective.
 */
async function getViewerActorIds(ctx: UserContext): Promise<Uuid[]> {
  if (ctx.account == null) return [];
  const memberships = await ctx.db.query.organizationMembershipTable.findMany({
    where: {
      memberAccountId: ctx.account.id,
      accepted: { isNotNull: true },
      organization: { kind: "organization" },
    },
    columns: { organizationAccountId: true },
    with: {
      organization: {
        columns: { id: true },
        with: { actor: { columns: { id: true } } },
      },
    },
  });
  return [
    ctx.account.actor.id,
    ...memberships.map(({ organization }) => organization.actor.id),
  ];
}

async function loadVisiblePostIds(
  ctx: UserContext,
  ids: readonly Uuid[],
): Promise<Set<Uuid>> {
  const actorIds = await getViewerActorIds(ctx);
  const rows = await ctx.db.query.postTable.findMany({
    columns: { id: true },
    where: {
      AND: [
        { id: { in: [...ids] } },
        actorIds.length < 1
          ? getPostAudienceFilter(null)
          : { OR: actorIds.map((id) => getPostAudienceFilter({ id })) },
      ],
    },
  });
  return new Set(rows.map((row) => row.id));
}

function getVisibilityLoaders(ctx: UserContext): NodeVisibilityLoaders {
  let loaders = visibilityLoaders.get(ctx);
  if (loaders == null) {
    const posts = new DataLoader<Uuid, boolean>(async (ids) => {
      const visible = await loadVisiblePostIds(ctx, ids);
      return ids.map((id) => visible.has(id));
    });
    const reactions = new DataLoader<string, boolean>(async (iris) => {
      const rows = await ctx.db.query.reactionTable.findMany({
        columns: { iri: true, postId: true },
        where: { iri: { in: [...iris] } },
      });
      const postIds = new Map(rows.map((row) => [row.iri, row.postId]));
      return await Promise.all(
        iris.map((iri) => {
          const postId = postIds.get(iri);
          return postId == null ? false : posts.load(postId);
        }),
      );
    });
    loaders = { posts, reactions };
    visibilityLoaders.set(ctx, loaders);
  }
  return loaders;
}

/**
 * Whether a root lookup may return the node.  Global IDs are not secrets, so
 * a post, or a reaction (which exposes its post), needs the same audience
 * check as every other way to reach the post.  Moderation is not part of it:
 * censored posts and posts of sanctioned authors stay reachable and redact
 * their own content.
 */
async function isNodeVisible(
  ctx: UserContext,
  model: unknown,
  id: string,
): Promise<boolean> {
  switch (model) {
    case "postTable":
      return await getVisibilityLoaders(ctx).posts.load(id as Uuid);
    case "reactionTable":
      return await getVisibilityLoaders(ctx).reactions.load(id);
    default:
      return true;
  }
}

/**
 * Resolve one root `node`/`nodes` item.  Hidden and missing posts both become
 * `null`, so the result does not reveal that a hidden post exists.
 */
export async function resolveVisibleNode<T>(
  ctx: UserContext,
  id: string,
  model: unknown,
  load: () => T | PromiseLike<T>,
): Promise<T | null> {
  if (!(await isNodeVisible(ctx, model, id))) return null;
  return await resolvePostNode(id, model, load);
}

/** Translate the Drizzle node loader's missing-post error at the root only. */
export async function resolvePostNode<T>(
  id: string,
  model: unknown,
  load: () => T | PromiseLike<T>,
): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    // Pothos Drizzle rejects missing rows, whereas Relay's nullable `node`
    // field must accommodate posts deleted after a client stored their IDs.
    // Match this exact loader error so database and nested resolver errors
    // retain their normal reporting behavior.
    if (
      model === "postTable" &&
      error instanceof Error &&
      error.constructor === Error &&
      error.message === `Model postTable(${id}) not found`
    ) {
      return null;
    }
    throw error;
  }
}
