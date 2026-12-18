import { isActor } from "@fedify/vocab";
import { persistActor, refreshActorHandle } from "@hackerspub/models/actor";
import type { RelationsFilter } from "@hackerspub/models/db";
import {
  getCensoredPostExclusionFilter,
  getPostVisibilityFilter,
} from "@hackerspub/models/post/visibility";
import { isPostObject } from "@hackerspub/models/post/core";
import { persistPost } from "@hackerspub/models/post/remote";
import { parseQuery } from "@hackerspub/models/search";
import { getSearchPostPage } from "@hackerspub/models/search-query";
import {
  FULL_HANDLE_REGEXP,
  HANDLE_REGEXP,
} from "@hackerspub/models/searchPatterns";
import type { Actor, Post as PostRow } from "@hackerspub/models/schema";
import { addPostToTimeline, expandLocales } from "@hackerspub/models/timeline";
import { sql } from "drizzle-orm";
import { createGraphQLError } from "graphql-yoga";
import { builder, type UserContext } from "./builder.ts";
import { getLookupPostVisibilityFilter, parseHttpUrl } from "./lookup.ts";
import { Post } from "./post.ts";

class EmptySearchQueryError extends Error {
  public constructor() {
    super("Query cannot be empty");
  }
}

builder.objectType(EmptySearchQueryError, {
  name: "EmptySearchQueryError",
  fields: (t) => ({
    message: t.expose("message", { type: "String" }),
  }),
});

const SearchedObject = builder.simpleObject("SearchedObject", {
  description:
    "Result of a searchObject lookup: a local redirect URL pointing to the " +
    "matched actor's profile page or post.",
  fields: (t) => ({
    url: t.string(),
  }),
});

function actorRedirectUrl(actor: Actor): string {
  return actor.accountId == null ? `/${actor.handle}` : `/@${actor.username}`;
}

async function postRedirect(
  ctx: UserContext,
  post: PostRow,
): Promise<{ url: string } | null> {
  const visible = await ctx.db.query.postTable.findFirst({
    columns: { id: true },
    where: {
      AND: [
        { id: post.id },
        getLookupPostVisibilityFilter(ctx.account?.actor ?? null),
      ],
    },
  });
  if (visible == null) return null;
  await addPostToTimeline(ctx.db, post);

  const postActor = await ctx.db.query.actorTable.findFirst({
    where: { id: post.actorId },
  });
  if (postActor == null) return null;

  let redirectUrl: string;
  if (postActor.accountId == null) {
    redirectUrl = `/${postActor.handle}/${post.id}`;
  } else if (post.noteSourceId != null) {
    redirectUrl = `/@${postActor.username}/${post.noteSourceId}`;
  } else if (post.articleSourceId != null) {
    redirectUrl = post.url ?? post.iri;
  } else {
    return null;
  }

  return { url: redirectUrl };
}

async function searchAsUrl(
  ctx: UserContext,
  query: string,
): Promise<{ url: string } | null> {
  const parsed = parseHttpUrl(query);
  if (parsed == null) return null;
  const url = parsed.href;

  // Cache check (DB only): try actor first so profile URLs (e.g.
  // `https://buttersc.one/@songbirds`) don't fall through to handle search
  // and accidentally match a same-username local account.  `actor.url` is
  // nullable and non-unique, so prefer the canonical `iri` match (mirroring
  // `lookupActorByUrl`) to avoid resolving to a different actor whose `url`
  // happens to collide with this `iri`.
  const cachedActorByIri = await ctx.db.query.actorTable.findFirst({
    where: { iri: url },
  });
  if (cachedActorByIri != null) {
    return { url: actorRedirectUrl(cachedActorByIri) };
  }
  const cachedActorByUrl = await ctx.db.query.actorTable.findFirst({
    where: { url },
  });
  if (cachedActorByUrl != null) {
    return { url: actorRedirectUrl(cachedActorByUrl) };
  }

  // Keep the canonical IRI lookup independent from the nullable, non-unique
  // human-facing URL lookup. This guarantees that `post_iri_unique` can serve
  // the common canonical case instead of an OR forcing a scan of `post`.
  const cachedPostByIri = await ctx.db.query.postTable.findFirst({
    where: {
      iri: url,
      sharedPostId: { isNull: true },
    },
  });
  if (cachedPostByIri != null) {
    return postRedirect(ctx, cachedPostByIri);
  }
  const cachedPostByUrl = await ctx.db.query.postTable.findFirst({
    where: {
      url,
      sharedPostId: { isNull: true },
    },
  });
  if (cachedPostByUrl != null) {
    return postRedirect(ctx, cachedPostByUrl);
  }

  // Guests must not trigger federation lookups: they would let unauthenticated
  // callers spawn outbound fetches and persist arbitrary remote objects.
  if (ctx.account == null) return null;

  // Federation lookup (single call): the URL may point to either an actor or
  // a post, so we dispatch on the response type instead of asking twice.
  const documentLoader = await ctx.fedCtx.getDocumentLoader({
    identifier: ctx.account.id,
  });
  let object;
  try {
    object = await ctx.fedCtx.lookupObject(url, { documentLoader });
  } catch {
    return null;
  }

  if (isActor(object)) {
    const persisted = await persistActor(ctx.fedCtx, object, {
      contextLoader: ctx.fedCtx.contextLoader,
      documentLoader,
      outbox: false,
    });
    if (persisted == null) return null;
    return { url: actorRedirectUrl(persisted) };
  }

  if (isPostObject(object)) {
    const persisted = await persistPost(ctx.fedCtx, object, {
      lookupRecovery: true,
      contextLoader: ctx.fedCtx.contextLoader,
      documentLoader,
    });
    if (persisted == null) return null;
    return postRedirect(ctx, persisted);
  }

  return null;
}

async function searchAsHandle(ctx: UserContext, query: string) {
  if (!HANDLE_REGEXP.test(query) && !FULL_HANDLE_REGEXP.test(query)) {
    return null;
  }

  // Check for local handle
  const match = HANDLE_REGEXP.exec(query);
  if (match) {
    const account = await ctx.db.query.accountTable.findFirst({
      where: { username: match[1].toLowerCase() },
    });
    if (account != null) {
      return { url: `/@${account.username}` };
    }
  }

  // Check for full handle
  const fullMatch = FULL_HANDLE_REGEXP.exec(query);
  if (!fullMatch) {
    return null;
  }

  const origin = `https://${fullMatch[2]}`;
  if (!URL.canParse(origin)) {
    return null;
  }
  const host = new URL(origin).host;

  let actor = await ctx.db.query.actorTable.findFirst({
    where: {
      username: fullMatch[1],
      OR: [{ instanceHost: host }, { handleHost: host }],
    },
  });

  if (
    actor != null &&
    (ctx.account == null ||
      actor.accountId != null ||
      actor.handleHost !== host)
  ) {
    // Keep an instance alias in the URL so the profile lookup does not
    // follow a canonical handle handoff to a different instance.
    const redirectUrl =
      actor.accountId == null
        ? `/@${actor.username}@${host}`
        : `/@${actor.username}`;
    return { url: redirectUrl };
  }

  // Guests must not trigger federation lookups: they would let unauthenticated
  // callers spawn outbound WebFinger / actor fetches and persist arbitrary
  // remote actors.
  if (ctx.account == null) return null;

  if (actor != null) {
    // Check which IRI owns the handle before obtaining the signed loader.
    const { id } = ctx.account;
    const holder = await refreshActorHandle(ctx.fedCtx, actor.id, {
      contextLoader: ctx.fedCtx.contextLoader,
      getDocumentLoader: () => ctx.fedCtx.getDocumentLoader({ identifier: id }),
    });
    return { url: `/${(holder ?? actor).handle}` };
  }

  const documentLoader = await ctx.fedCtx.getDocumentLoader({
    identifier: ctx.account.id,
  });
  let object;
  try {
    object = await ctx.fedCtx.lookupObject(query, { documentLoader });
  } catch {
    return null;
  }

  if (!isActor(object)) {
    return null;
  }

  actor = await persistActor(ctx.fedCtx, object!, {
    contextLoader: ctx.fedCtx.contextLoader,
    documentLoader,
    outbox: false,
  });

  if (actor == null) {
    return null;
  }
  return { url: `/${actor.handle}` };
}

builder.queryFields((t) => ({
  searchPost: t.connection({
    type: Post,
    description:
      "Full-text post search. Supports keyword operators (see the " +
      "`searchGuide` query for syntax). Only forward pagination is " +
      "supported (`before`/`last` are rejected). Excludes boost wrappers; " +
      "returns only original posts.",
    args: {
      query: t.arg.string({ required: true }),
      languages: t.arg({
        type: ["Locale"],
        defaultValue: [],
      }),
    },
    async resolve(_, args, ctx) {
      if (args.last != null || args.before != null) {
        throw createGraphQLError("Backward pagination is not supported");
      }
      const window = args.first ?? 25;
      const until = args.after == null ? undefined : new Date(args.after);
      const query = args.query.trim();
      if (!query) {
        throw createGraphQLError("Query cannot be empty");
      }

      const parsedQuery = parseQuery(query);
      if (!parsedQuery) {
        throw createGraphQLError("Invalid search query format");
      }

      const signedAccount = ctx.account;

      const languages = args.languages ?? [];
      const filterLanguages =
        languages.length < 1
          ? signedAccount?.hideForeignLanguages && signedAccount.locales != null
            ? expandLocales(signedAccount.locales)
            : undefined
          : expandLocales(
              languages.flatMap((l) =>
                l.language !== l.baseName
                  ? [l.baseName, l.language]
                  : [l.baseName],
              ),
            );

      const postFilter: RelationsFilter<"postTable"> = {
        AND: [
          getPostVisibilityFilter(signedAccount?.actor ?? null),
          // Guests only search public posts (not unlisted):
          ...(signedAccount == null
            ? [{ visibility: "public" } satisfies RelationsFilter<"postTable">]
            : []),
          getCensoredPostExclusionFilter(signedAccount?.actor.id),
          { sharedPostId: { isNull: true } },
        ],
      };

      const postPage = await getSearchPostPage(
        ctx.db,
        parsedQuery,
        postFilter,
        {
          limit: window + 1,
          until,
          languages: filterLanguages,
        },
      );

      // The extra candidate supplies the next cursor without loading its body
      // and relations along with the posts that will actually be returned.
      const postIds = postPage.slice(0, window).map(({ id }) => id);
      const loadedPosts =
        postIds.length < 1
          ? []
          : await ctx.db.query.postTable.findMany({
              where: { id: { in: postIds } },
              with: {
                actor: {
                  with: {
                    instance: true,
                    followers: {
                      where:
                        signedAccount == null
                          ? { RAW: sql`false` }
                          : { followerId: signedAccount.actor.id },
                    },
                    blockees: {
                      where:
                        signedAccount == null
                          ? { RAW: sql`false` }
                          : { blockeeId: signedAccount.actor.id },
                    },
                    blockers: {
                      where:
                        signedAccount == null
                          ? { RAW: sql`false` }
                          : { blockerId: signedAccount.actor.id },
                    },
                  },
                },
                link: { with: { creator: true } },
                mentions: {
                  with: { actor: true },
                },
                media: true,
                shares: {
                  where:
                    signedAccount == null
                      ? { RAW: sql`false` }
                      : { actorId: signedAccount.actor.id },
                },
                reactions: {
                  where:
                    signedAccount == null
                      ? { RAW: sql`false` }
                      : { actorId: signedAccount.actor.id },
                },
                replyTarget: {
                  with: {
                    actor: {
                      with: {
                        instance: true,
                        followers: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { followerId: signedAccount.actor.id },
                        },
                        blockees: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { blockeeId: signedAccount.actor.id },
                        },
                        blockers: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { blockerId: signedAccount.actor.id },
                        },
                      },
                    },
                    link: { with: { creator: true } },
                    mentions: {
                      with: { actor: true },
                    },
                    media: true,
                  },
                },
                quotedPost: {
                  with: {
                    actor: {
                      with: {
                        instance: true,
                        followers: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { followerId: signedAccount.actor.id },
                        },
                        blockees: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { blockeeId: signedAccount.actor.id },
                        },
                        blockers: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { blockerId: signedAccount.actor.id },
                        },
                      },
                    },
                    link: { with: { creator: true } },
                    mentions: {
                      with: { actor: true },
                    },
                    media: true,
                  },
                },
                sharedPost: {
                  with: {
                    actor: {
                      with: {
                        instance: true,
                        followers: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { followerId: signedAccount.actor.id },
                        },
                        blockees: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { blockeeId: signedAccount.actor.id },
                        },
                        blockers: {
                          where:
                            signedAccount == null
                              ? { RAW: sql`false` }
                              : { blockerId: signedAccount.actor.id },
                        },
                      },
                    },
                    link: { with: { creator: true } },
                    mentions: {
                      with: { actor: true },
                    },
                    media: true,
                    shares: {
                      where:
                        signedAccount == null
                          ? { RAW: sql`false` }
                          : { actorId: signedAccount.actor.id },
                    },
                    reactions: {
                      where:
                        signedAccount == null
                          ? { RAW: sql`false` }
                          : { actorId: signedAccount.actor.id },
                    },
                    replyTarget: {
                      with: {
                        actor: {
                          with: {
                            instance: true,
                            followers: {
                              where:
                                signedAccount == null
                                  ? { RAW: sql`false` }
                                  : { followerId: signedAccount.actor.id },
                            },
                            blockees: {
                              where:
                                signedAccount == null
                                  ? { RAW: sql`false` }
                                  : { blockeeId: signedAccount.actor.id },
                            },
                            blockers: {
                              where:
                                signedAccount == null
                                  ? { RAW: sql`false` }
                                  : { blockerId: signedAccount.actor.id },
                            },
                          },
                        },
                        link: { with: { creator: true } },
                        mentions: {
                          with: { actor: true },
                        },
                        media: true,
                      },
                    },
                    quotedPost: {
                      with: {
                        actor: {
                          with: {
                            instance: true,
                            followers: {
                              where:
                                signedAccount == null
                                  ? { RAW: sql`false` }
                                  : { followerId: signedAccount.actor.id },
                            },
                            blockees: {
                              where:
                                signedAccount == null
                                  ? { RAW: sql`false` }
                                  : { blockeeId: signedAccount.actor.id },
                            },
                            blockers: {
                              where:
                                signedAccount == null
                                  ? { RAW: sql`false` }
                                  : { blockerId: signedAccount.actor.id },
                            },
                          },
                        },
                        link: { with: { creator: true } },
                        mentions: {
                          with: { actor: true },
                        },
                        media: true,
                      },
                    },
                  },
                },
              },
              orderBy: { published: "desc" },
            });
      const postsById = new Map(loadedPosts.map((post) => [post.id, post]));
      const posts = postPage.flatMap(({ id }) => {
        const post = postsById.get(id);
        return post == null ? [] : [post];
      });

      return {
        pageInfo: {
          hasNextPage: postPage.length > window,
          hasPreviousPage: false,
          startCursor:
            postPage.length < 2 ? null : postPage[1].published.toISOString(),
          endCursor:
            postPage.length < 2
              ? null
              : postPage.at(-1)!.published.toISOString(),
        },
        edges: posts.map((post, i) => ({
          node: post,
          cursor: postPage[i + 1]?.published.toISOString() ?? "",
          added: post.published,
        })),
      };
    },
  }),
  searchObject: t.field({
    type: SearchedObject,
    nullable: true,
    description:
      "Look up a single actor or post by its fediverse handle (e.g., " +
      "@alice@mastodon.social) or URL. Returns a local redirect URL, or null " +
      "if nothing matches. For authenticated users, triggers federated " +
      "WebFinger/ActivityPub lookups for uncached objects and re-checks " +
      "cached canonical actor handles. A cached instance alias redirects " +
      "to its own profile path.",
    errors: {
      types: [EmptySearchQueryError],
    },
    args: {
      query: t.arg.string({ required: true }),
    },
    async resolve(_, args, ctx) {
      const query = args.query.trim();
      if (!query) {
        throw new EmptySearchQueryError();
      }

      const result = await searchAsUrl(ctx, query);

      return result == null ? await searchAsHandle(ctx, query) : result;
    },
  }),
}));
