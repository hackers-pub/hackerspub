import { assertAccountActorNotSuspended } from "./moderation.ts";
import { Follow, Reject, Undo } from "@fedify/vocab";
import {
  aliasedTable,
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
import { toRecipient } from "./actor.ts";
import type { ApplicationContext } from "./context.ts";
import type { Database } from "./db.ts";
import {
  createFollowNotification,
  deleteFollowNotification,
} from "./notification.ts";
import {
  type Account,
  type Actor,
  actorTable,
  type Following,
  followingTable,
} from "./schema.ts";
import { feedRefillTask } from "./tasks.ts";
import type { Uuid } from "./uuid.ts";
import { transactional } from "./tx.ts";

export function createFollowingIri(
  fedCtx: ApplicationContext,
  follower: Account,
): URL {
  return new URL(
    `#follow/${crypto.randomUUID()}`,
    fedCtx.getActorUri(follower.id),
  );
}

async function followOperation(
  fedCtx: ApplicationContext,
  follower: Account & { actor: Actor },
  followee: Actor,
): Promise<Following | undefined> {
  const { db } = fedCtx;
  await assertAccountActorNotSuspended(db, follower.id);
  const rows = await db
    .insert(followingTable)
    .values({
      iri: createFollowingIri(fedCtx, follower).href,
      followerId: follower.actor.id,
      followeeId: followee.id,
      accepted: followee.accountId == null ? null : sql`CURRENT_TIMESTAMP`,
    })
    .onConflictDoNothing()
    .returning();
  if (rows.length > 0 && followee.accountId == null) {
    await fedCtx.sendActivity(
      { identifier: follower.id },
      toRecipient(followee),
      new Follow({
        id: new URL(rows[0].iri),
        actor: fedCtx.getActorUri(follower.id),
        object: new URL(followee.iri),
      }),
      {
        orderingKey: rows[0].iri,
        excludeBaseUris: [new URL(fedCtx.canonicalOrigin)],
      },
    );
  } else if (rows.length > 0 && followee.accountId != null) {
    await updateFolloweesCount(db, rows[0].followerId, 1);
    await updateFollowersCount(db, rows[0].followeeId, 1);
    await createFollowNotification(
      db,
      followee.accountId,
      follower.actor,
      rows[0].accepted,
      fedCtx,
    );
    await fedCtx.enqueueTask(feedRefillTask, {
      source: "follow",
      followIri: rows[0].iri,
    });
  }
  return rows[0];
}

export const follow = transactional(followOperation);

export async function acceptFollowing(
  db: Database,
  iri: string | URL,
): Promise<Following | undefined>;
export async function acceptFollowing(
  db: Database,
  follower: Account & { actor: Actor },
  followee: Actor,
): Promise<Following | undefined>;
export async function acceptFollowing(
  db: Database,
  iriOrFollower: string | URL | (Account & { actor: Actor }),
  followee?: Actor,
): Promise<Following | undefined> {
  let rows: Following[];
  if (typeof iriOrFollower === "string" || iriOrFollower instanceof URL) {
    const iri = iriOrFollower.toString();
    rows = await db
      .update(followingTable)
      .set({
        accepted: sql`CURRENT_TIMESTAMP`,
      })
      .where(and(eq(followingTable.iri, iri), isNull(followingTable.accepted)))
      .returning();
  } else if (followee == null) {
    return undefined;
  } else {
    const follower = iriOrFollower;
    rows = await db
      .update(followingTable)
      .set({
        accepted: sql`CURRENT_TIMESTAMP`,
      })
      .where(
        and(
          eq(followingTable.followerId, follower.actor.id),
          eq(followingTable.followeeId, followee.id),
          isNull(followingTable.accepted),
        ),
      )
      .returning();
  }
  if (rows.length > 0) {
    await updateFolloweesCount(db, rows[0].followerId, 1);
    await updateFollowersCount(db, rows[0].followeeId, 1);
  }
  return rows[0];
}

async function unfollowOperation(
  fedCtx: ApplicationContext,
  follower: Account & { actor: Actor },
  followee: Actor,
): Promise<Following | undefined> {
  const { db } = fedCtx;
  const rows = await db
    .delete(followingTable)
    .where(
      and(
        eq(followingTable.followerId, follower.actor.id),
        eq(followingTable.followeeId, followee.id),
      ),
    )
    .returning();
  if (rows.length > 0 && followee.accountId == null) {
    await fedCtx.sendActivity(
      { identifier: follower.id },
      toRecipient(followee),
      new Undo({
        actor: fedCtx.getActorUri(follower.id),
        object: new Follow({
          id: new URL(rows[0].iri),
          actor: fedCtx.getActorUri(follower.id),
          object: new URL(followee.iri),
        }),
      }),
      {
        orderingKey: rows[0].iri,
        excludeBaseUris: [new URL(fedCtx.canonicalOrigin)],
      },
    );
  }
  if (rows.length > 0 && rows[0].accepted != null) {
    await updateFolloweesCount(db, rows[0].followerId, -1);
    await updateFollowersCount(db, rows[0].followeeId, -1);
    if (followee.accountId != null) {
      await deleteFollowNotification(db, followee.accountId, follower.actor);
    }
  }
  return rows[0];
}

export const unfollow = transactional(unfollowOperation);

async function removeFollowerOperation(
  fedCtx: ApplicationContext,
  followee: Account & { actor: Actor },
  follower: Actor,
): Promise<Following | undefined> {
  const { db } = fedCtx;
  const rows = await db
    .delete(followingTable)
    .where(
      and(
        eq(followingTable.followerId, follower.id),
        eq(followingTable.followeeId, followee.actor.id),
      ),
    )
    .returning();
  if (rows.length < 1) return undefined;
  if (rows[0].accepted != null) {
    await updateFolloweesCount(db, rows[0].followerId, -1);
    await updateFollowersCount(db, rows[0].followeeId, -1);
  }
  await deleteFollowNotification(db, followee.id, follower);
  if (follower.accountId == null) {
    await fedCtx.sendActivity(
      { identifier: followee.id },
      toRecipient(follower),
      new Reject({
        id: new URL(
          `/#reject/${followee.id}/${follower.id}/${rows[0].iri}`,
          fedCtx.getActorUri(followee.id),
        ),
        actor: fedCtx.getActorUri(followee.id),
        object: new Follow({
          id: new URL(rows[0].iri),
          actor: new URL(follower.iri),
          object: fedCtx.getActorUri(followee.id),
        }),
      }),
      { orderingKey: rows[0].iri },
    );
  }
  return rows[0];
}

export const removeFollower = transactional(removeFollowerOperation);

export type FollowState = "none" | "pending" | "accepted";

export async function getFollowStatesByActorId(
  db: Database,
  followerId: Uuid,
  followeeIds: readonly Uuid[],
): Promise<Map<Uuid, FollowState>> {
  if (followeeIds.length < 1) return new Map();
  const rows = await db
    .select({
      followeeId: followingTable.followeeId,
      accepted: followingTable.accepted,
    })
    .from(followingTable)
    .where(
      and(
        eq(followingTable.followerId, followerId),
        inArray(followingTable.followeeId, followeeIds as Uuid[]),
      ),
    );
  return new Map(
    rows.map((row) => [
      row.followeeId,
      row.accepted == null ? "pending" : "accepted",
    ]),
  );
}

export async function getFollowedActorIds(
  db: Database,
  followerId: Uuid,
  followeeIds: readonly Uuid[],
): Promise<Set<Uuid>> {
  if (followeeIds.length < 1) return new Set();
  const rows = await db
    .select({ followeeId: followingTable.followeeId })
    .from(followingTable)
    .where(
      and(
        eq(followingTable.followerId, followerId),
        inArray(followingTable.followeeId, followeeIds as Uuid[]),
        isNotNull(followingTable.accepted),
      ),
    );
  return new Set(rows.map((row) => row.followeeId));
}

export async function getFollowerActorIds(
  db: Database,
  followeeId: Uuid,
  followerIds: readonly Uuid[],
): Promise<Set<Uuid>> {
  if (followerIds.length < 1) return new Set();
  const rows = await db
    .select({ followerId: followingTable.followerId })
    .from(followingTable)
    .where(
      and(
        eq(followingTable.followeeId, followeeId),
        inArray(followingTable.followerId, followerIds as Uuid[]),
        isNotNull(followingTable.accepted),
      ),
    );
  return new Set(rows.map((row) => row.followerId));
}

export async function getMutualFollowerActorIds(
  db: Database,
  viewerId: Uuid,
  profileActorId: Uuid,
): Promise<Uuid[]> {
  // The "followers you know" intersection: actors that follow `profileActorId`
  // and that the viewer also follows (both follows accepted).  `f` is the
  // profile's followers; `g` is the viewer's followees, joined on the shared
  // actor so only the mutual ones survive.  Ordered by the profile-side follow,
  // newest first.
  const f = aliasedTable(followingTable, "f");
  const g = aliasedTable(followingTable, "g");
  const rows = await db
    .select({ followerId: f.followerId })
    .from(f)
    .innerJoin(g, eq(g.followeeId, f.followerId))
    .where(
      and(
        eq(f.followeeId, profileActorId),
        isNotNull(f.accepted),
        eq(g.followerId, viewerId),
        isNotNull(g.accepted),
      ),
    )
    .orderBy(desc(f.created));
  return rows.map((row) => row.followerId);
}

export interface RankedFollowerRow {
  iri: string;
  accepted: Date | null;
  created: Date;
  follower: Actor;
}

/**
 * Fetches one page of an actor's accepted followers, ordered so that the
 * followers the viewer also follows ("followers you know") come first, then the
 * rest by most recent follow.  When `viewerId` is `null` (a guest), there are no
 * mutual followers, so this degrades to plain newest-first order.  Pagination is
 * by `limit`/`offset`; `iri` is the final tiebreaker so the order is stable
 * across pages.
 */
export async function getRankedFollowerPage(
  db: Database,
  viewerId: Uuid | null,
  followeeId: Uuid,
  limit: number,
  offset: number,
): Promise<RankedFollowerRow[]> {
  if (limit <= 0) return [];
  const base = db
    .select({
      iri: followingTable.iri,
      accepted: followingTable.accepted,
      created: followingTable.created,
      follower: actorTable,
    })
    .from(followingTable)
    .innerJoin(actorTable, eq(actorTable.id, followingTable.followerId))
    .where(
      and(
        eq(followingTable.followeeId, followeeId),
        isNotNull(followingTable.accepted),
      ),
    );
  // Newest follow first, with `iri` (the primary key) as a stable tiebreaker.
  // For a guest there are no mutual followers, so this is the whole order.
  // (A constant rank like `sql`1`` must NOT be added here: a bare integer in
  // `ORDER BY` is a positional column reference in Postgres, not a constant.)
  if (viewerId == null) {
    return await base
      .orderBy(desc(followingTable.created), followingTable.iri)
      .limit(limit)
      .offset(offset);
  }
  // 0 for followers the viewer also follows (so they sort first), 1 otherwise.
  // The correlated subquery is embedded as a Drizzle query builder so the
  // aliased `following` table renders its `FROM` declaration correctly.
  const viewerFollows = aliasedTable(followingTable, "viewer_follows");
  const mutualRank = sql<number>`CASE WHEN EXISTS (${db
    .select({ one: sql`1` })
    .from(viewerFollows)
    .where(
      and(
        eq(viewerFollows.followerId, viewerId),
        eq(viewerFollows.followeeId, followingTable.followerId),
        isNotNull(viewerFollows.accepted),
      ),
    )}) THEN 0 ELSE 1 END`;
  return await base
    .orderBy(mutualRank, desc(followingTable.created), followingTable.iri)
    .limit(limit)
    .offset(offset);
}

// PostgreSQL `integer` upper bound.  Remote servers report their own
// collection sizes, so a counter must never be pushed past it.
const MAX_COUNT = 2147483647;

/**
 * Adjusts an actor's cached followees count after a following row has been
 * inserted, accepted, or deleted.
 *
 * For a local actor, the count is recomputed from the `following` table, so
 * it is always exact.  For a remote actor, the count is the value the remote
 * server last reported plus the changes we have observed since, so `delta`
 * is applied to it.  That cached value can drift, e.g., when the remote
 * collection was hidden and the actor was persisted with `0`, so when the
 * result would go negative it falls back to the number of accepted followings
 * we know about, which is a lower bound of the real count.  The fallback is
 * used only then, because the subquery is evaluated once per statement: under
 * concurrent unfollows it may still count a row another transaction has just
 * deleted, while the cached count itself is re-read after the row lock.
 * See also <https://github.com/hackers-pub/hackerspub/issues/394>.
 */
export async function updateFolloweesCount(
  db: Database,
  followerId: Uuid,
  delta: number,
): Promise<Actor | undefined> {
  const knownCount = sql`(
    SELECT count(*)
    FROM ${followingTable}
    WHERE ${followingTable.followerId} = ${followerId}
      AND ${followingTable.accepted} IS NOT NULL
  )`;
  const rows = await db
    .update(actorTable)
    .set({
      followeesCount: sql`
      CASE WHEN ${actorTable.accountId} IS NULL
        THEN CASE
          WHEN ${actorTable.followeesCount}::bigint + ${delta} < 0
            THEN ${knownCount}
          ELSE LEAST(${actorTable.followeesCount}::bigint + ${delta}, ${MAX_COUNT})
        END
        ELSE ${knownCount}
      END
    `,
    })
    .where(eq(actorTable.id, followerId))
    .returning();
  return rows[0];
}

/**
 * Adjusts an actor's cached followers count after a following row has been
 * inserted, accepted, or deleted.  See {@link updateFolloweesCount} for how
 * local and remote actors are handled differently.
 */
export async function updateFollowersCount(
  db: Database,
  followeeId: Uuid,
  delta: number,
): Promise<Actor | undefined> {
  const knownCount = sql`(
    SELECT count(*)
    FROM ${followingTable}
    WHERE ${followingTable.followeeId} = ${followeeId}
      AND ${followingTable.accepted} IS NOT NULL
  )`;
  const rows = await db
    .update(actorTable)
    .set({
      followersCount: sql`
      CASE WHEN ${actorTable.accountId} IS NULL
        THEN CASE
          WHEN ${actorTable.followersCount}::bigint + ${delta} < 0
            THEN ${knownCount}
          ELSE LEAST(${actorTable.followersCount}::bigint + ${delta}, ${MAX_COUNT})
        END
        ELSE ${knownCount}
      END
    `,
    })
    .where(eq(actorTable.id, followeeId))
    .returning();
  return rows[0];
}
