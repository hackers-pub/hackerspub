import type { DocumentLoader } from "@fedify/fedify";
import {
  getActorHandle,
  getActorTypeName,
  isActor,
  Link,
  PropertyValue,
  traverseCollection,
} from "@fedify/vocab";
import * as vocab from "@fedify/vocab";
import {
  type Database,
  type RelationsFilter,
  isTransaction,
  type Transaction,
} from "@hackerspub/models/db";
import { getLogger } from "@logtape/logtape";
import {
  aliasedTable,
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  getAvatarUrl as getAccountAvatarUrl,
  renderAccountLinks,
} from "./account.ts";
import type { ApplicationContext } from "./context.ts";
import { isActorSuspended } from "./moderation.ts";
import { toDate } from "./date.ts";
import metadata from "./package.json" with { type: "json" };
import { persistInstance } from "./instance.ts";
import { renderMarkup } from "./markup.ts";
import { isNewsBotActorType, refreshNewsScoresForActor } from "./news.ts";
import { isPostObject } from "./post/core.ts";
import { persistPost, persistSharedPost } from "./post/remote.ts";
import {
  REMOTE_FETCH_TIMEOUT_MS,
  withDocumentLoaderTimeout,
} from "./post/remote-fetch.ts";
import {
  getRequestWorkSignal,
  throwIfRequestWorkAborted,
  trackRequestWork,
} from "./request-work.ts";
import {
  type Account,
  type AccountEmail,
  type AccountLink,
  type Actor,
  actorHandleWriteLockTable,
  actorTable,
  followingTable,
  type Instance,
  instanceTable,
  type Medium,
  type NewActor,
  type NewInstance,
  pinTable,
  type Post,
  postTable,
} from "./schema.ts";
import { queueAfterCommit } from "./tx.ts";
import { generateUuidV7, type Uuid } from "./uuid.ts";
export { getAvatarUrl } from "./avatar.ts";

const logger = getLogger(["hackerspub", "models", "actor"]);
const FEATURED_POST_LIMIT = 20;
const HANDLE_LOOKUP_CONCURRENCY = 5;
const actorHandleWrites = new WeakMap<Transaction, Promise<unknown>>();

function runActorHandleWrite<T>(
  db: Database,
  write: (tx: Transaction) => Promise<T>,
): Promise<T> {
  if (!isTransaction(db)) return db.transaction(write);
  // Queue the savepoint itself on the parent transaction so sibling actor
  // writes cannot overlap. Roll back locally if a resolver catches an abort.
  const run = () => db.transaction(write);
  const previous = actorHandleWrites.get(db);
  const current = previous == null ? run() : previous.then(run, run);
  actorHandleWrites.set(db, current);
  return current.finally(() => {
    if (actorHandleWrites.get(db) === current) actorHandleWrites.delete(db);
  });
}

type OptionalActorValue<T> = { success: true; value: T } | { success: false };

async function getOptionalActorValue<T>(
  actorId: URL,
  property: string,
  getter: () => Promise<T>,
): Promise<OptionalActorValue<T>> {
  try {
    return { success: true, value: await getter() };
  } catch (error) {
    logger.debug(
      "Failed to load optional actor {property} for {actorId}: {error}",
      { actorId: actorId.href, property, error },
    );
    return { success: false };
  }
}

// PostgreSQL `integer` upper bound for the cached collection counts.
const MAX_COLLECTION_COUNT = 2147483647;

/**
 * Picks the value to cache for a remote actor's `following` or `followers`
 * count.  Remote servers often hide these collections (e.g., Misskey's
 * private follow lists, or suspended Mastodon accounts answer 403), in which
 * case the collection cannot be fetched or has no `totalItems`.  That means
 * the count is *unknown*, not zero, so the previously cached count is kept.
 * Treating it as zero let later local unfollows push the cached count below
 * zero; see <https://github.com/hackers-pub/hackerspub/issues/394>.
 * Reported values are also clamped into the range the column can store.
 */
function getCollectionCount(
  result: OptionalActorValue<{ totalItems: number | null } | null>,
  persistedCount: number | undefined,
): number {
  const totalItems = result.success ? result.value?.totalItems : null;
  if (totalItems == null || !Number.isFinite(totalItems)) {
    return persistedCount ?? 0;
  }
  return Math.min(Math.max(Math.trunc(totalItems), 0), MAX_COLLECTION_COUNT);
}

async function mapWithConcurrencyLimit<T, TResult>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<TResult>,
): Promise<TResult[]> {
  if (items.length < 1) return [];
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async (_, workerIndex) => {
      const result: TResult[] = [];
      // Distribute indices per worker to cap concurrent network lookups.
      for (let i = workerIndex; i < items.length; i += concurrency) {
        result.push(await mapper(items[i]));
      }
      return result;
    },
  );
  return (await Promise.all(workers.map(trackRequestWork))).flat();
}

export async function syncActorFromAccount(
  fedCtx: ApplicationContext,
  account: Account & {
    avatarMedium: Medium | null;
    emails: AccountEmail[];
    links: AccountLink[];
  },
  options: { bioHtml?: string } = {},
): Promise<
  Actor & {
    account: Account & {
      avatarMedium: Medium | null;
      emails: AccountEmail[];
      links: AccountLink[];
    };
    instance: Instance;
  }
> {
  const instance: NewInstance = {
    host: fedCtx.host,
    software: "hackerspub",
    softwareVersion: metadata.version,
  };
  const { db, kv, storage: disk } = fedCtx;
  const instances = await db
    .insert(instanceTable)
    .values(instance)
    .onConflictDoUpdate({
      target: instanceTable.host,
      set: {
        ...instance,
        updated: sql`CURRENT_TIMESTAMP`,
      },
    })
    .returning();
  const values: Omit<NewActor, "id"> = {
    iri: fedCtx.getActorUri(account.id).href,
    type: account.kind === "organization" ? "Organization" : "Person",
    username: account.username,
    instanceHost: instance.host,
    handleHost: instance.host,
    accountId: account.id,
    name: account.name,
    bioHtml:
      options.bioHtml ??
      (await renderMarkup(fedCtx, account.bio, { docId: account.id, kv })).html,
    automaticallyApprovesFollowers: true,
    inboxUrl: fedCtx.getInboxUri(account.id).href,
    sharedInboxUrl: fedCtx.getInboxUri().href,
    featuredUrl: fedCtx.getFeaturedUri(account.id).href,
    avatarUrl: await getAccountAvatarUrl(disk, account),
    fieldHtmls: Object.fromEntries(
      renderAccountLinks(account.links).map((pair) => [pair.name, pair.value]),
    ),
    url: new URL(`/@${account.username}`, fedCtx.origin).href,
    updated: account.updated,
    created: account.created,
    published: account.created,
  };
  const rows = await db
    .insert(actorTable)
    .values({ id: generateUuidV7(), ...values })
    .onConflictDoUpdate({
      target: actorTable.accountId,
      set: values,
      setWhere: eq(actorTable.accountId, account.id),
    })
    .returning();
  return { ...rows[0], account, instance: instances[0] };
}

interface PersistActorOptions {
  contextLoader?: DocumentLoader;
  documentLoader?: DocumentLoader;
  outbox?: boolean;
  featured?: boolean;
  collectionDocumentLoader?: DocumentLoader;
}

type PersistedActor = Actor & {
  instance: Instance;
  account: Account | null;
  successor: Actor | null;
};

type ActorHandle = Pick<NewActor, "username" | "handleHost">;
type ActorHandleClaim = ActorHandle & Pick<NewActor, "iri" | "instanceHost">;

async function discoverActorHandle(
  ctx: ApplicationContext,
  actor: vocab.Actor,
  iri: URL,
  cached: Actor | undefined,
): Promise<string> {
  const options = { trimLeadingAt: true };
  if (
    cached != null &&
    cached.handleHost !== iri.host &&
    !cached.username.startsWith("! ") &&
    (iri.protocol === "http:" || iri.protocol === "https:")
  ) {
    // An IRI alone gives Fedify only the data needed for reverse WebFinger,
    // so it cannot fall back to the actor's preferred username.
    const reverse = await getActorHandle(iri, options).catch(() => undefined);
    if (reverse != null) return reverse;
    const handle = `${cached.username}@${cached.handleHost}`;
    const owners = await lookupHandleSelfLinks(ctx, `acct:${handle}`);
    // Unknown ownership during an outage is not a reason to replace a
    // cached canonical handle with the instance-local fallback.
    if (owners.length === 0 || owners.includes(iri.href)) return handle;
  }
  return await getActorHandle(actor, options);
}

export function persistActor(
  ctx: ApplicationContext,
  actor: vocab.Actor,
  options: PersistActorOptions = {},
): Promise<PersistedActor | undefined> {
  return persistActorWithHandle(ctx, actor, options);
}

async function persistActorWithHandle(
  ctx: ApplicationContext,
  actor: vocab.Actor,
  options: PersistActorOptions,
  verifiedHandle?: ActorHandle,
): Promise<PersistedActor | undefined> {
  throwIfRequestWorkAborted();
  if (actor.id == null) return undefined;
  else if (actor.inboxId == null) {
    logger.warn("Actor {actorId} has no inbox.", { actorId: actor.id.href });
    return undefined;
  }
  if (actor.id.origin === ctx.canonicalOrigin) {
    return await getPersistedActor(ctx.db, actor.id.href);
  }
  const { db } = ctx;
  // Remote actors under an active moderation suspension are federation-
  // blocked: their activities are dropped at this single choke point
  // (nearly every inbox handler bails when the actor fails to persist),
  // and their cached profile stays frozen for the duration.  Actor
  // deletion does not go through persistActor, so cleanup is unaffected.
  const persisted = await getPersistedActor(db, actor.id.href);
  if (persisted != null && isActorSuspended(persisted)) {
    logger.debug("Dropping activity from federation-blocked actor {actorId}.", {
      actorId: actor.id.href,
    });
    return undefined;
  }
  const instance = await persistInstance(db, actor.id.host);
  let handle = verifiedHandle;
  if (handle == null) {
    try {
      const discovered = await discoverActorHandle(
        ctx,
        actor,
        actor.id,
        persisted,
      );
      const separator = discovered.indexOf("@");
      handle = {
        username: discovered.substring(0, separator),
        handleHost: discovered.substring(separator + 1),
      };
    } catch (error) {
      logger.warn("Failed to get handle for actor {actorId}: {error}", {
        actorId: actor.id.href,
        error,
      });
      return undefined;
    }
  }
  const signal = getRequestWorkSignal();
  // Property getters do not expose their inherited loader. When no loader
  // was supplied, retain authenticated federation fetches using the instance
  // actor rather than falling back to the generic unauthenticated loader.
  const documentLoader =
    signal == null
      ? options.documentLoader
      : (options.documentLoader ??
        (await ctx.getDocumentLoader({
          identifier: new URL(ctx.canonicalOrigin).host,
        })));
  const requestOptions =
    signal == null
      ? options
      : {
          ...options,
          documentLoader: withDocumentLoaderTimeout(
            documentLoader!,
            REMOTE_FETCH_TIMEOUT_MS,
            signal,
          ),
          contextLoader: withDocumentLoaderTimeout(
            options.contextLoader ?? ctx.contextLoader,
            REMOTE_FETCH_TIMEOUT_MS,
            signal,
          ),
        };
  const getterOpts = { ...requestOptions, suppressError: true };
  const collectionOpts = {
    ...getterOpts,
    documentLoader:
      options.collectionDocumentLoader ?? getterOpts.documentLoader,
  };
  throwIfRequestWorkAborted();
  const [attachments, avatar, header, followees, followers] = await Promise.all(
    [
      trackRequestWork(Array.fromAsync(actor.getAttachments(getterOpts))),
      trackRequestWork(actor.getIcon(getterOpts)),
      trackRequestWork(actor.getImage(getterOpts)),
      trackRequestWork(
        getOptionalActorValue(actor.id, "following", () =>
          actor.getFollowing(collectionOpts),
        ),
      ),
      trackRequestWork(
        getOptionalActorValue(actor.id, "followers", () =>
          actor.getFollowers(collectionOpts),
        ),
      ),
    ],
  );
  // Vocabulary getters may suppress the loader's abort error and return null.
  throwIfRequestWorkAborted();
  const tags: Record<string, string> = {};
  const emojis: Record<string, string> = {};
  for await (const tag of actor.getTags(getterOpts)) {
    throwIfRequestWorkAborted();
    if (tag instanceof vocab.Hashtag) {
      if (tag.name == null || tag.href == null) continue;
      tags[tag.name.toString().toLowerCase()] = tag.href.href;
    } else if (tag instanceof vocab.Emoji) {
      if (tag.name == null) continue;
      const icon = await tag.getIcon(getterOpts);
      throwIfRequestWorkAborted();
      if (
        icon?.url == null ||
        (icon.url instanceof vocab.Link && icon.url.href == null)
      ) {
        continue;
      }
      emojis[tag.name.toString()] =
        icon.url instanceof URL ? icon.url.href : icon.url.href!.href;
    }
  }
  throwIfRequestWorkAborted();
  const successor = await actor.getSuccessor(getterOpts);
  throwIfRequestWorkAborted();
  const successorActor = isActor(successor)
    ? await persistActor(ctx, successor, requestOptions)
    : null;
  const values: Omit<NewActor, "id"> = {
    iri: actor.id.href,
    type: getActorTypeName(actor),
    ...handle,
    instanceHost: instance.host,
    name: actor.name?.toString(),
    bioHtml: actor.summary?.toString(),
    automaticallyApprovesFollowers: !actor.manuallyApprovesFollowers,
    inboxUrl: actor.inboxId.href,
    sharedInboxUrl: actor.endpoints?.sharedInbox?.href,
    followersUrl: actor.followersId?.href,
    featuredUrl: actor.featuredId?.href,
    avatarUrl:
      avatar?.url instanceof Link ? avatar.url.href?.href : avatar?.url?.href,
    headerUrl:
      header?.url instanceof Link ? header.url.href?.href : header?.url?.href,
    fieldHtmls: Object.fromEntries(
      attachments
        .filter((a) => a instanceof PropertyValue)
        .map((p) => [p.name, p.value]),
    ),
    emojis,
    tags,
    url: actor.url instanceof Link ? actor.url.href?.href : actor.url?.href,
    followeesCount: getCollectionCount(followees, persisted?.followeesCount),
    followersCount: getCollectionCount(followers, persisted?.followersCount),
    aliases: actor.aliasIds?.map((a) => a.href),
    successorId:
      successorActor == null || !successorActor.aliases.includes(actor.id.href)
        ? null
        : successorActor.id,
    updated: toDate(actor.updated) ?? undefined,
    published: toDate(actor.published),
  };
  // Capture the prior type to detect a bot/non-bot transition below.  The
  // upsert already touches this row by iri, so the extra indexed read is
  // negligible against this function's network I/O.
  const priorActor = await db.query.actorTable.findFirst({
    where: { iri: actor.id.href },
    columns: { type: true },
  });
  const { candidates, owners } = await lookupHandleOwners(ctx, values);
  const saved = await runActorHandleWrite(db, async (tx) => {
    // Competing writes may share either the canonical handle or the unique
    // (username, instanceHost) pair. Write both lock rows in a stable order.
    // At REPEATABLE READ a concurrent write invalidates a stale snapshot
    // instead of letting it miss a newly committed holder.
    const hosts = [...new Set([values.handleHost, values.instanceHost])].sort();
    await tx
      .insert(actorHandleWriteLockTable)
      .values(hosts.map((host) => ({ key: `${values.username}@${host}` })))
      .onConflictDoUpdate({
        target: actorHandleWriteLockTable.key,
        set: { key: actorHandleWriteLockTable.key },
      });
    throwIfRequestWorkAborted();

    // Return a local conflict before taking any handles away from remote rows.
    const conflict = await tx.query.actorTable.findFirst({
      with: { account: true, successor: true },
      where: {
        username: values.username,
        instanceHost: values.instanceHost,
        iri: { ne: values.iri },
        accountId: { isNotNull: true },
      },
    });
    if (conflict != null) {
      logger.warn(
        "Actor {iri} conflicts with existing actor {existingIri} on" +
          " (username, instance_host); returning existing actor without updating.",
        { iri: values.iri, existingIri: conflict.iri },
      );
      return { conflict };
    }
    const id = persisted?.id ?? generateUuidV7();
    const released = await releaseHandle(tx, values, candidates, owners);
    throwIfRequestWorkAborted();
    const canonicalOwners = owners.get(values.handleHost) ?? [];
    // On refusal, preserve both columns of any separate handle on the
    // current row. Keep the requested handle if ownership is inconclusive.
    const preserveHandle = sql`
      ${actorTable.username} not like '! %' and (
        ${actorTable.username} <> ${values.username}
        or ${actorTable.handleHost} <> ${values.handleHost}
        or ${canonicalOwners.length === 0 || canonicalOwners.includes(values.iri)}
      )
    `;
    const [actor] = await tx
      .insert(actorTable)
      .values({
        ...values,
        id,
        username: released ? values.username : `! ${id}`,
      })
      .onConflictDoUpdate({
        target: actorTable.iri,
        set: {
          ...values,
          username: released
            ? values.username
            : sql`
                case when ${preserveHandle} then ${actorTable.username}
                  else '! ' || ${actorTable.id}
                end
              `,
          handleHost: released
            ? values.handleHost
            : sql`
                case when ${preserveHandle} then ${actorTable.handleHost}
                  else ${values.handleHost}
                end
              `,
        },
      })
      .returning();
    return { actor };
  });
  if (saved.conflict != null) return { ...saved.conflict, instance };
  const result = { ...saved.actor, instance };
  // If this actor just crossed the bot/non-bot boundary, which of its shares
  // count toward News changed; re-score the links it shares.  Best-effort
  // (swallows its own errors) so it never blocks actor persistence.
  if (
    priorActor != null &&
    isNewsBotActorType(priorActor.type) !== isNewsBotActorType(result.type)
  ) {
    await refreshNewsScoresForActor(db, result.id);
  }
  const featured =
    options.featured === false ? null : await actor.getFeatured(getterOpts);
  throwIfRequestWorkAborted();
  if (featured != null) {
    const featuredPosts: Post[] = [];
    let featuredPostCount = 0;
    for await (const object of traverseCollection(featured, getterOpts)) {
      throwIfRequestWorkAborted();
      if (!isPostObject(object)) continue;
      if (featuredPostCount >= FEATURED_POST_LIMIT) break;
      const p = await persistPost(ctx, object, {
        ...requestOptions,
        actor: result,
        replies: false,
      });
      if (p != null) featuredPosts.push(p);
      featuredPostCount++;
    }
    throwIfRequestWorkAborted();
    featuredPosts.reverse();
    await db.delete(pinTable).where(eq(pinTable.actorId, result.id));
    for (const p of featuredPosts) {
      if (p.actorId !== result.id) continue;
      await db
        .insert(pinTable)
        .values({ postId: p.id, actorId: result.id })
        .onConflictDoNothing();
    }
  }
  const outbox = options.outbox ? await actor.getOutbox(getterOpts) : null;
  throwIfRequestWorkAborted();
  if (outbox != null) {
    let i = 0;
    for await (const activity of traverseCollection(outbox, getterOpts)) {
      throwIfRequestWorkAborted();
      if (activity instanceof vocab.Create) {
        let object: vocab.Object | null;
        try {
          object = await activity.getObject(getterOpts);
        } catch (error) {
          throwIfRequestWorkAborted();
          logger.warn(
            "Failed to get object for activity {activityId}: {error}",
            { activityId: activity.id?.href, error },
          );
          continue;
        }
        throwIfRequestWorkAborted();
        if (!isPostObject(object)) continue;
        const persisted = await persistPost(ctx, object, {
          ...requestOptions,
          actor: result,
          replies: false,
        });
        if (persisted != null) i++;
      } else if (activity instanceof vocab.Announce) {
        const persisted = await persistSharedPost(ctx, activity, {
          ...requestOptions,
          actor: result,
        });
        if (persisted != null) i++;
      }
      if (i >= 10) break;
    }
  }
  throwIfRequestWorkAborted();
  return { ...result, account: null, successor: successorActor ?? null };
}

function handleClaimants(handle: ActorHandleClaim) {
  return and(
    eq(actorTable.username, handle.username),
    ne(actorTable.iri, handle.iri),
    isNull(actorTable.accountId),
    or(
      eq(actorTable.instanceHost, handle.instanceHost),
      eq(actorTable.handleHost, handle.handleHost),
    ),
  );
}

async function lookupHandleOwners(
  ctx: ApplicationContext,
  handle: ActorHandleClaim,
): Promise<{
  candidates: ReadonlyMap<Uuid, string>;
  owners: ReadonlyMap<string, string[]>;
}> {
  const rows = await ctx.db
    .select({ id: actorTable.id, host: actorTable.handleHost })
    .from(actorTable)
    .where(handleClaimants(handle));
  const candidates = new Map(rows.map(({ id, host }) => [id, host]));
  if (candidates.size === 0) return { candidates, owners: new Map() };
  // Check both the incoming handle and any distinct handle implicated by
  // the instance username constraint. No ownership lock is needed for I/O.
  const hosts = new Set([handle.handleHost, ...candidates.values()]);
  const owners = new Map(
    await Promise.all(
      [...hosts].map(
        async (host) =>
          [
            host,
            await lookupHandleSelfLinks(ctx, `acct:${handle.username}@${host}`),
          ] as const,
      ),
    ),
  );
  return { candidates, owners };
}

/**
 * Takes a handle away from the other remote actors that still claim it, so
 * that the actor persisted under `iri` can have it.
 *
 * Another row with the same handle is stale when the server changed the
 * actor's IRI (a lost database, a switch of server software, or an account
 * moved to another web domain while keeping its handle).  Left alone,
 * lookups by the handle keep finding the stale row and deliver to its dead
 * inbox, and a stale row on the same instance host makes the unique
 * (username, instance_host) constraint refuse the new one.
 *
 * `getActorHandle()` falls back to the actor's `preferredUsername` and IRI
 * host when its IRI has no WebFinger, so the old actor of a moved account
 * still gets the handle when it is persisted again.  Therefore the handle
 * is taken from its holders only when the handle's WebFinger has a `self`
 * link to `iri`.
 *
 * Like Mastodon's `ActivityPub::ProcessAccountService`, the stale rows are
 * not merged into the new one, since their IRI may belong to another
 * identity; they are renamed to a username that no server can give out
 * (`!` and a space).  A stale actor that is still alive gets its own handle
 * back the next time it is persisted and the handle's WebFinger links to it.
 *
 * @returns `false` if the incoming actor cannot hold the handle without
 *          displacing an actor whose claim is still valid or unverified.
 */
async function releaseHandle(
  db: Transaction,
  handle: ActorHandleClaim,
  candidates: ReadonlyMap<Uuid, string>,
  owners: ReadonlyMap<string, string[]>,
): Promise<boolean> {
  const { iri } = handle;
  const claimsHandle = handleClaimants(handle);
  const stale = await db
    .select({
      id: actorTable.id,
      iri: actorTable.iri,
      handleHost: actorTable.handleHost,
    })
    .from(actorTable)
    .where(claimsHandle);
  if (stale.length < 1) return true;
  // A WebFinger result may predate a concurrent handoff. Only release
  // claims that were present when we checked their domains.
  if (
    !owners.get(handle.handleHost)?.includes(iri) ||
    stale.some((actor) => {
      const holders = owners.get(actor.handleHost);
      return (
        candidates.get(actor.id) !== actor.handleHost ||
        holders == null ||
        holders.length === 0 ||
        holders.includes(actor.iri)
      );
    })
  ) {
    logger.info(
      "Actor {iri} claims the handle @{username}@{handleHost}, but its" +
        " WebFinger does not confirm the handoff; leaving the handle to" +
        " {staleIris}.",
      () => ({ ...handle, iri, staleIris: stale.map((a) => a.iri) }),
    );
    return false;
  }
  for (const { id, iri: staleIri, handleHost } of stale) {
    logger.info(
      "Actor {iri} has the handle @{username}@{handleHost}, which {staleIri}" +
        " held before; renaming the stale actor.",
      { ...handle, iri, staleIri },
    );
    // A concurrent persistence may have given the row another handle since
    // it was selected; leave it alone then.
    await db
      .update(actorTable)
      .set({ username: `! ${id}` })
      .where(
        and(
          eq(actorTable.id, id),
          eq(actorTable.handleHost, handleHost),
          claimsHandle,
        ),
      );
  }
  return true;
}

/**
 * Looks up the ActivityPub actor IRIs that a handle's WebFinger links to
 * with `self` links.  Returns an empty array when the lookup fails.
 */
async function lookupHandleSelfLinks(
  ctx: ApplicationContext,
  resource: string,
): Promise<string[]> {
  const requestSignal = getRequestWorkSignal();
  const timeout = AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS);
  let jrd: Awaited<ReturnType<ApplicationContext["lookupWebFinger"]>>;
  try {
    jrd = await ctx.lookupWebFinger(resource, {
      signal:
        requestSignal == null
          ? timeout
          : AbortSignal.any([requestSignal, timeout]),
    });
  } catch (error) {
    throwIfRequestWorkAborted();
    logger.warn("Failed to look up WebFinger for {resource}: {error}", {
      resource,
      error,
    });
    return [];
  }
  throwIfRequestWorkAborted();
  const iris: string[] = [];
  for (const link of jrd?.links ?? []) {
    if (link.rel !== "self" || link.href == null) continue;
    if (
      link.type != null &&
      !link.type.startsWith("application/activity+json") &&
      !link.type.startsWith("application/ld+json")
    ) {
      continue;
    }
    if (!URL.canParse(link.href)) continue;
    iris.push(new URL(link.href).href);
  }
  return iris;
}

/**
 * How often {@link refreshActorHandle} checks a cached actor's handle.
 */
export const HANDLE_RECHECK_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Checks whether a remote actor that a handle lookup found in the database
 * still holds the handle. If the handle's WebFinger links to another actor,
 * fetches that actor and persists it only if it corroborates the handoff.
 *
 * This lets a lookup by handle notice that an account moved to a new IRI
 * while keeping its handle, which no activity from the old actor announces.
 * Since it makes an outbound WebFinger request, call it only for
 * authenticated requests; it throttles checks for the same handle assignment for
 * {@link HANDLE_RECHECK_INTERVAL_MS}.
 *
 * @param ctx The application context.
 * @param actorId The ID of the actor found in the database by its handle.
 * @param options The loaders to fetch the new actor with.  The document
 *                loader is only obtained when there is a new actor to fetch.
 * @returns The actor that holds the handle now, or `null` if the given
 *          actor still does (or it could not be told otherwise).
 */
export async function refreshActorHandle(
  ctx: ApplicationContext,
  actorId: Uuid,
  options: {
    contextLoader?: DocumentLoader;
    getDocumentLoader?: () => DocumentLoader | Promise<DocumentLoader>;
  } = {},
): Promise<PersistedActor | null> {
  const cached = await ctx.db.query.actorTable.findFirst({
    columns: { iri: true, username: true, handleHost: true, accountId: true },
    where: { id: actorId },
  });
  if (
    cached == null ||
    cached.accountId != null ||
    cached.username.startsWith("!")
  ) {
    return null;
  }
  const handle = `${cached.username}@${cached.handleHost}`;
  const key = `actor-handle-check/${actorId}/${handle}`;
  if ((await ctx.kv.get(key)) != null) return null;
  // A transaction may retry after a competing handle write. Throttle only
  // once the transaction that checked the handle has committed.
  await queueAfterCommit(ctx, async () => {
    await ctx.kv.set(key, true, HANDLE_RECHECK_INTERVAL_MS);
  });
  const holders = await lookupHandleSelfLinks(ctx, `acct:${handle}`);
  if (holders.length < 1 || holders.includes(cached.iri)) return null;
  const loaders = {
    contextLoader: options.contextLoader,
    documentLoader: await options.getDocumentLoader?.(),
  };
  let object: vocab.Object | null;
  try {
    object = await ctx.lookupObject(holders[0], loaders);
  } catch (error) {
    logger.warn("Failed to fetch the actor {iri}: {error}", {
      iri: holders[0],
      error,
    });
    return null;
  }
  if (!isActor(object) || object.id?.href !== holders[0]) return null;
  const reverse = await getActorHandle(object.id, {
    trimLeadingAt: true,
  }).catch(() => undefined);
  if (reverse != null) {
    if (reverse !== handle) return null;
  } else {
    const host = URL.parse(`https://${cached.handleHost}`)?.hostname;
    const sameDomain =
      host != null &&
      (object.id.hostname === host || object.id.hostname.endsWith(`.${host}`));
    // Without reverse discovery, the receiving actor must agree on its
    // username. On an unrelated domain it must also name the previous IRI.
    if (
      object.preferredUsername?.toString() !== cached.username ||
      (!sameDomain &&
        !object.aliasIds.some((alias) => alias.href === cached.iri))
    )
      return null;
  }
  const persisted = await persistActorWithHandle(
    ctx,
    object,
    { ...loaders, outbox: false },
    { username: cached.username, handleHost: cached.handleHost },
  );
  if (
    persisted == null ||
    persisted.username !== cached.username ||
    persisted.handleHost !== cached.handleHost
  ) {
    return null;
  }
  return persisted;
}

/**
 * Whether the actor is a remote actor under an active moderation
 * suspension, i.e. federation-blocked.  Inbound write paths check this on
 * the *cached* actor row too, since `persistActor`'s own guard only fires
 * when the actor is (re)persisted; cleanup paths (undo, unpin, deletion)
 * deliberately skip the check so a blocked actor's leftovers can still be
 * removed.
 */
export function isFederationBlocked(
  actor: Pick<Actor, "accountId" | "suspended" | "suspendedUntil">,
  now: Date = new Date(),
): boolean {
  return actor.accountId == null && isActorSuspended(actor, now);
}

/**
 * Whether the actor *cached* under the given IRI is federation-blocked.
 * Inbox handlers call this before dereferencing an activity's objects, so
 * a blocked actor cannot make this instance spend remote fetches on
 * content that would be dropped anyway.  Unknown actors return `false`
 * (nothing cached to block yet).
 */
export async function isCachedActorFederationBlocked(
  db: Database,
  actorId: URL | string | null,
): Promise<boolean> {
  if (actorId == null) return false;
  const actor = await db.query.actorTable.findFirst({
    where: { iri: actorId.toString() },
    columns: { accountId: true, suspended: true, suspendedUntil: true },
  });
  return actor != null && isFederationBlocked(actor);
}

export function getPersistedActor(
  db: Database,
  iri: string | URL,
): Promise<
  | (Actor & {
      instance: Instance;
      account: Account | null;
      successor: Actor | null;
    })
  | undefined
> {
  return db.query.actorTable.findFirst({
    with: { instance: true, account: true, successor: true },
    where: { iri: iri.toString() },
  });
}

const KV_UNREACHABLE_HANDLES_NAMESPACE = "unreachable-handles";

export async function persistActorsByHandles(
  ctx: ApplicationContext,
  handles: string[],
): Promise<Record<string, Actor & { instance: Instance }>> {
  throwIfRequestWorkAborted();
  const filter: RelationsFilter<"actorTable">[] = [];
  const handlesToFetch = new Set<string>();
  for (let handle of handles) {
    handle = handle.trim().replace(/^@/, "").trim();
    if (!handle.includes("@")) continue;
    let [username, host] = handle.split("@");
    username = username.trim();
    host = host.trim();
    if (username === "" || host === "") continue;
    handlesToFetch.add(`@${username}@${host}`);
    filter.push({
      username,
      OR: [{ instanceHost: host }, { handleHost: host }],
    });
  }
  if (filter.length < 1) return {};
  const { db } = ctx;
  const existingActors = await db.query.actorTable.findMany({
    with: { instance: true },
    where: { OR: [...filter] },
  });
  const result: Record<string, Actor & { instance: Instance }> = {};
  for (const actor of existingActors) {
    result[actor.handle] = actor;
    handlesToFetch.delete(actor.handle);
    if (actor.instanceHost !== actor.handleHost) {
      const handle = `@${actor.username}@${actor.instanceHost}`;
      result[handle] = actor;
      handlesToFetch.delete(handle);
    }
  }
  const handlesToFetchArray = [...handlesToFetch];
  const unreachableHandles = await ctx.kv.getMany<string>(
    handlesToFetchArray.map(
      (handle) => `${KV_UNREACHABLE_HANDLES_NAMESPACE}/${handle}`,
    ),
  );
  unreachableHandles.forEach((v, i) => {
    if (v === "1") handlesToFetch.delete(handlesToFetchArray[i]);
  });
  const documentLoader = await ctx.getDocumentLoader({
    identifier: new URL(ctx.canonicalOrigin).host,
  });
  const signal = getRequestWorkSignal();
  const contextLoader =
    signal == null
      ? ctx.contextLoader
      : withDocumentLoaderTimeout(
          ctx.contextLoader,
          REMOTE_FETCH_TIMEOUT_MS,
          signal,
        );
  const lookupHandles = [...handlesToFetch];
  const apActors = await mapWithConcurrencyLimit(
    lookupHandles,
    HANDLE_LOOKUP_CONCURRENCY,
    async (handle) => {
      throwIfRequestWorkAborted();
      // The raw lookup still owns work after the rendering timeout wins.
      // Register it before racing so snapshot/admission ownership survives.
      const lookup = trackRequestWork(
        ctx.lookupObject(handle, {
          documentLoader,
          contextLoader,
          signal,
        }),
      ).catch((error) => {
        throwIfRequestWorkAborted();
        logger.warn("Failed to lookup actor {handle}: {error}", {
          handle,
          error,
        });
        return null;
      });
      const timedOut = Symbol("actor lookup timed out");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), 5_000);
      });
      try {
        const actor = await Promise.race([lookup, timeout]);
        throwIfRequestWorkAborted();
        if (actor === timedOut) {
          logger.warn("Timeout while looking up actor {handle}, skipping.", {
            handle,
          });
          await ctx.kv.set(
            `${KV_UNREACHABLE_HANDLES_NAMESPACE}/${handle}`,
            "1",
            300_000,
          );
          return null;
        }
        return actor;
      } finally {
        clearTimeout(timer);
      }
    },
  );
  for (const apActor of apActors) {
    if (!isActor(apActor)) continue;
    const actor = await persistActor(ctx, apActor, {
      ...ctx,
      documentLoader,
      outbox: false,
    });
    if (actor == null) continue;
    const handle = `@${actor.username}@${actor.instance.host}`;
    result[handle] = actor;
  }
  return result;
}

export function toRecipient(actor: Actor): vocab.Recipient {
  return {
    id: new URL(actor.iri),
    inboxId: new URL(actor.inboxUrl),
    endpoints:
      actor.sharedInboxUrl == null
        ? null
        : {
            sharedInbox: new URL(actor.sharedInboxUrl),
          },
  };
}

export interface ActorStats {
  total: number;
  notes: number;
  notesWithReplies: number;
  shares: number;
  articles: number;
}

export async function getActorStats(
  db: Database,
  actorId: Uuid,
): Promise<ActorStats> {
  const rows = await db
    .select({
      total: count(),
      notes: sql<number>`
      coalesce(
        sum(
          CASE WHEN ${postTable.type} = 'Note' AND
                    ${postTable.replyTargetId} IS NULL AND
                    ${postTable.replyTargetIri} IS NULL AND
                    ${postTable.sharedPostId} IS NULL
            THEN 1
            ELSE 0
          END
        ),
        0
      )::integer`,
      notesWithReplies: sql<number>`
      coalesce(
        sum(
          CASE WHEN ${postTable.type} = 'Note' AND
                    ${postTable.sharedPostId} IS NULL
            THEN 1
            ELSE 0
          END
        ),
        0
      )::integer`,
      shares: sql<number>`
      coalesce(
        sum(CASE WHEN ${postTable.sharedPostId} IS NULL THEN 0 ELSE 1 END),
        0
      )::integer
    `,
      articles: sql<number>`
      coalesce(
        sum(
          CASE WHEN ${postTable.type} = 'Article' AND
                    ${postTable.sharedPostId} IS NULL
            THEN 1
            ELSE 0
          END
        ),
        0
      )::integer
    `,
    })
    .from(postTable)
    .where(eq(postTable.actorId, actorId));
  if (rows.length > 0) return rows[0];
  return { total: 0, notes: 0, notesWithReplies: 0, shares: 0, articles: 0 };
}

export interface RecommendActorsOptions {
  mainLocale?: string;
  locales?: string[];
  account?: Account & { actor: Actor };
  limit?: number;
}

export async function recommendActors(
  db: Database,
  { mainLocale, locales, account, limit }: RecommendActorsOptions = {},
): Promise<(Actor & { account?: Account | null })[]> {
  const mainLanguage =
    mainLocale == null ? undefined : mainLocale.replace(/-.*$/, "");
  const languages =
    locales == null ? undefined : locales.map((l) => l.replace(/-.*$/, ""));
  if (languages != null && locales != null) {
    for (const locale of locales) {
      if (!languages.includes(locale)) languages.push(locale);
    }
  }
  const stats = db
    .select({
      actorId: actorTable.id,
      local: sql<number>`
        CASE
          WHEN ${actorTable.accountId} IS NULL THEN 0
          ELSE 1
        END`.as("local"),
      followersCount: actorTable.followersCount,
      reactionsCount:
        sql<number>`coalesce(sum(${postTable.reactionsCount}), 0)`.as(
          "likesCount",
        ),
      repliesCount: sql<number>`coalesce(sum(${postTable.repliesCount}), 0)`.as(
        "repliesCount",
      ),
      sharesCount: sql<number>`coalesce(sum(${postTable.sharesCount}), 0)`.as(
        "sharesCount",
      ),
      postsCount: sql<number>`
        sum(CASE
          WHEN ${postTable.language} = ${mainLocale ?? null} THEN 1
          WHEN ${postTable.language} = ${mainLanguage ?? null} THEN 1
          ELSE 0
        END)
      `.as("postsCount"),
    })
    .from(actorTable)
    .leftJoin(postTable, eq(postTable.actorId, actorTable.id))
    .where(
      and(
        eq(actorTable.type, "Person"),
        languages == null || languages.length < 1
          ? undefined
          : inArray(postTable.language, languages),
        account == null
          ? undefined
          : and(
              or(
                isNull(actorTable.accountId),
                ne(actorTable.accountId, account.id),
              ),
              notInArray(
                postTable.actorId,
                db
                  .select({ followeeId: followingTable.followeeId })
                  .from(followingTable)
                  .where(eq(followingTable.followerId, account.actor.id)),
              ),
            ),
      ),
    )
    .groupBy(actorTable.id, actorTable.accountId, actorTable.followersCount);
  const statsCte = db.$with("stats").as(stats);
  const f1 = aliasedTable(followingTable, "f1");
  const f2 = aliasedTable(followingTable, "f2");
  const follows = db
    .select({
      followeeId: f2.followeeId,
      followersCount: count().as("followersCount"),
    })
    .from(f1)
    .innerJoin(f2, eq(f1.followeeId, f2.followerId))
    .where(account == null ? sql`false` : eq(f1.followerId, account.actor.id))
    .groupBy(f2.followeeId);
  const followsCte = db.$with("follows").as(follows);
  const subquery = db
    .with(statsCte, followsCte)
    .select({ actorId: statsCte.actorId })
    .from(statsCte)
    .leftJoin(followsCte, eq(statsCte.actorId, followsCte.followeeId))
    .orderBy(
      desc(
        sql`
          ${statsCte.reactionsCount} / (${statsCte.reactionsCount} + 15.0) +
          ${statsCte.repliesCount} / (${statsCte.repliesCount} + 5.0) +
          ${statsCte.sharesCount} / (${statsCte.sharesCount} + 10.0) +
          ${statsCte.followersCount} / (${statsCte.followersCount} + 50.0) +
          CASE
            WHEN ${followsCte.followersCount} IS NULL THEN 0
            ELSE ${followsCte.followersCount} / (${followsCte.followersCount} + 5.0)
          END * 5+
          ${statsCte.postsCount} / (${statsCte.postsCount} + 15.0) * 5 +
          ${statsCte.local} * 5
          `,
      ),
    );
  const actorIds = (
    limit == null ? await subquery : await subquery.limit(limit)
  ).map(({ actorId }) => actorId);
  if (actorIds.length < 1) return [];
  const actors = await db.query.actorTable.findMany({
    with: { account: true },
    where: { id: { in: actorIds } },
    limit,
  });
  actors.sort((a, b) => actorIds.indexOf(a.id) - actorIds.indexOf(b.id));
  return actors;
}
