import { getLogger } from "@logtape/logtape";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { type ApnsNotificationOptions, sendApnsNotification } from "./apns.ts";
import { type FcmNotificationOptions, sendFcmNotification } from "./fcm.ts";
import { sendWebPushNotification } from "./webpush.ts";
import type { ApplicationContext } from "./context.ts";
import { type Database, runInTransaction, type Transaction } from "./db.ts";
import {
  type Account,
  accountTable,
  type Actor,
  actorTable,
  type CustomEmoji,
  type Instance,
  type Notification,
  notificationTable,
  type NotificationType,
  type Post,
} from "./schema.ts";
import { queueAfterCommit } from "./tx.ts";
import { generateUuidV7, type Uuid } from "./uuid.ts";

const logger = getLogger(["hackerspub", "models", "notification"]);

type NotificationDatabase = Database | Transaction;
type NotificationPushContext = Pick<
  ApplicationContext,
  "afterCommit" | "rootDb"
>;

export async function countUnreadNotifications(
  db: NotificationDatabase,
  accountId: Uuid,
): Promise<number> {
  return db.$count(
    notificationTable,
    and(
      eq(notificationTable.accountId, accountId),
      sql`${notificationTable.created} > COALESCE(
        (
          SELECT ${accountTable.notificationRead}
          FROM ${accountTable}
          WHERE ${accountTable.id} = ${accountId}
        ),
        '-infinity'::timestamptz
      )`,
      or(
        gt(
          db.$count(
            actorTable,
            sql`${actorTable.id} = ANY(${notificationTable.actorIds})`,
          ),
          0,
        ),
        and(
          eq(notificationTable.type, "invitation_granted"),
          sql`cardinality(${notificationTable.actorIds}) = 0`,
        ),
      ),
    ),
  );
}

async function sendApnsNotificationBestEffort(
  db: Database,
  options: ApnsNotificationOptions,
): Promise<void> {
  try {
    await sendApnsNotification(db, options);
  } catch (error) {
    logger.error(
      "Failed to send APNS notification after persistence for account {accountId}, notification {notificationId}, type {type}: {error}",
      {
        accountId: options.accountId,
        notificationId: options.notificationId,
        type: options.type,
        error,
      },
    );
  }
}

async function sendFcmNotificationBestEffort(
  db: Database,
  options: FcmNotificationOptions,
): Promise<void> {
  try {
    await sendFcmNotification(db, options);
  } catch (error) {
    logger.error(
      "Failed to send FCM notification after persistence for account {accountId}, notification {notificationId}, type {type}: {error}",
      {
        accountId: options.accountId,
        notificationId: options.notificationId,
        type: options.type,
        error,
      },
    );
  }
}

async function sendPushNotificationsBestEffort(
  db: NotificationDatabase,
  options: ApnsNotificationOptions & FcmNotificationOptions,
): Promise<void> {
  const pushDb = db as Database;
  await Promise.all([
    sendApnsNotificationBestEffort(pushDb, options),
    sendFcmNotificationBestEffort(pushDb, options),
    sendWebPushNotificationBestEffort(pushDb, options),
  ]);
}

async function sendWebPushNotificationBestEffort(
  db: Database,
  options: ApnsNotificationOptions & FcmNotificationOptions,
): Promise<void> {
  try {
    await sendWebPushNotification(db, options);
  } catch (error) {
    logger.error(
      "Failed to send Web Push notification after persistence for account {accountId}, notification {notificationId}, type {type}: {error}",
      {
        accountId: options.accountId,
        notificationId: options.notificationId,
        type: options.type,
        error,
      },
    );
  }
}

/**
 * Creates a new notification record in the database.
 * @param db Database instance
 * @param accountId The ID of the account to notify
 * @param type The type of notification
 * @param post The post associated with this notification (null for 'follow' type)
 * @param actorId The actor that triggered this notification
 * @param pushContext Optional transaction context for deferring push until commit
 * @returns The created notification record or undefined if it couldn't be created
 */
export async function createNotification(
  db: NotificationDatabase,
  accountId: Uuid,
  type: NotificationType,
  post: Pick<Post, "id"> | null,
  actorId: Uuid,
  created?: Date | null,
  emoji?: string | CustomEmoji | null,
  pushContext?: NotificationPushContext,
): Promise<Notification | undefined> {
  // Suppress notifications triggered by an actor the recipient has muted.
  // The only exception: a `reply` or `mention` from a muted actor the recipient
  // ALSO follows still notifies (muting someone you follow only hides them from
  // feeds). Every other notification type (and any type from a muted actor the
  // recipient does not follow) is suppressed. Muting is local-only, so this is
  // enforced at creation time: a later unmute does not retroactively recover
  // notifications that were never created.
  const muted = await db.query.mutingTable.findFirst({
    where: {
      muteeId: actorId,
      muter: { accountId },
    },
  });
  if (muted != null) {
    const followExempt = type === "reply" || type === "mention";
    if (!followExempt) return undefined;
    const following = await db.query.followingTable.findFirst({
      where: {
        followeeId: actorId,
        accepted: { isNotNull: true },
        follower: { accountId },
      },
    });
    if (following == null) return undefined;
  }

  const postId = post?.id;
  const sendPush = async (notificationId: Uuid) => {
    const deliver = () =>
      sendPushNotificationsBestEffort(pushContext?.rootDb ?? db, {
        accountId,
        notificationId,
        type,
        actorId,
        postId,
        emoji,
      });
    if (pushContext == null) await deliver();
    else await queueAfterCommit(pushContext, deliver);
  };
  const effectiveCreated =
    created == null
      ? sql`CURRENT_TIMESTAMP`
      : sql`${created.toISOString()}::timestamptz`;
  const explicitCreatedIsNewer =
    created == null
      ? sql`FALSE`
      : sql`${created.toISOString()}::timestamptz > ${notificationTable.created}`;
  const getExistingFollowNotification = async () => {
    const rows = await db.select().from(notificationTable).where(sql`
        ${notificationTable.accountId} = ${accountId}
        AND ${notificationTable.type} = 'follow'
        AND ${notificationTable.actorIds} = ARRAY[${actorId}]::uuid[]
      `);
    return rows[0];
  };
  const getExistingNotification = async () => {
    const rows = await db
      .select()
      .from(notificationTable)
      .where(notificationWhere);
    return rows[0];
  };
  const notificationWhere = and(
    eq(notificationTable.accountId, accountId),
    eq(notificationTable.type, type),
    post == null
      ? isNull(notificationTable.postId)
      : eq(notificationTable.postId, post.id),
    emoji == null
      ? undefined
      : typeof emoji === "string"
        ? eq(notificationTable.emoji, emoji)
        : eq(notificationTable.customEmojiId, emoji.id),
  );
  const mergeableNotificationWhere = and(
    notificationWhere,
    sql`(NOT (${actorId} = ANY(${notificationTable.actorIds})) OR ${explicitCreatedIsNewer})`,
  );

  // Follow notifications are unique by actorIds, not by post/emoji fields, so
  // they need an exact actorIds lookup instead of the generic merge/update
  // path used by notifications that collapse multiple actors into one row.
  if (type === "follow") {
    const existing = await getExistingFollowNotification();
    if (existing != null) {
      return existing;
    }
  }

  // Update first so mergeable notifications still work inside an existing
  // transaction, where a unique-violation insert would abort the transaction.
  if (type !== "follow") {
    const mergedRows = await db
      .update(notificationTable)
      .set({
        actorIds: sql`
          CASE
            WHEN ${actorId} = ANY(${notificationTable.actorIds})
            THEN ${notificationTable.actorIds}
            ELSE array_append(${notificationTable.actorIds}, ${actorId})
          END
        `,
        created: sql`GREATEST(${notificationTable.created}, ${effectiveCreated})`,
      })
      .where(mergeableNotificationWhere)
      .returning();
    const merged = mergedRows[0];
    if (merged != null) {
      await sendPush(merged.id);
      return merged;
    }
  }

  try {
    const id = generateUuidV7();
    const notificationRows = await db
      .insert(notificationTable)
      .values({
        id,
        accountId,
        type,
        postId,
        actorIds: [actorId],
        emoji: typeof emoji === "string" ? emoji : null,
        customEmojiId:
          typeof emoji === "string" || emoji == null ? null : emoji.id,
        created: created ?? sql`CURRENT_TIMESTAMP`,
      })
      .onConflictDoNothing()
      .returning();
    const inserted = notificationRows[0];
    if (inserted != null) {
      await sendPush(inserted.id);
      return inserted;
    }
    if (type === "follow") {
      return await getExistingFollowNotification();
    }
    const mergedRows = await db
      .update(notificationTable)
      .set({
        actorIds: sql`
          CASE
            WHEN ${actorId} = ANY(${notificationTable.actorIds})
            THEN ${notificationTable.actorIds}
            ELSE array_append(${notificationTable.actorIds}, ${actorId})
          END
        `,
        created: sql`GREATEST(${notificationTable.created}, ${effectiveCreated})`,
      })
      .where(mergeableNotificationWhere)
      .returning();
    const merged = mergedRows[0];
    if (merged != null) {
      await sendPush(merged.id);
      return merged;
    }
    return await getExistingNotification();
  } catch (error) {
    logger.error("Failed to create notification: {error}", { error });
    return undefined;
  }
}

/**
 * Delivers an already-persisted notification through the existing push
 * channels, best effort.
 *
 * Callers that write notification rows inside a transaction use this after the
 * commit, so a rolled-back write can never have pushed already.
 */
export async function sendNotificationPush(
  db: Database,
  options: {
    accountId: Uuid;
    notificationId: Uuid;
    type: NotificationType;
    actorId: Uuid | null;
    postId?: Uuid | null;
  },
): Promise<void> {
  await sendPushNotificationsBestEffort(db, {
    accountId: options.accountId,
    notificationId: options.notificationId,
    type: options.type,
    actorId: options.actorId,
    postId: options.postId ?? undefined,
    emoji: null,
  });
}

async function sendInsertedNotificationPush(
  db: NotificationDatabase,
  notification: Notification,
  actorId: Uuid,
): Promise<void> {
  await sendPushNotificationsBestEffort(db, {
    accountId: notification.accountId,
    notificationId: notification.id,
    type: notification.type,
    actorId,
    postId: notification.postId,
    emoji: null,
  });
}

export async function createOrganizationInvitationNotification(
  db: NotificationDatabase,
  accountId: Uuid,
  organizationActorId: Uuid,
): Promise<Notification | undefined> {
  return await runInTransaction(db, async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${`${organizationActorId}:${accountId}`}, 0)
      )
    `);
    const existing = await tx.select().from(notificationTable).where(sql`
        ${notificationTable.accountId} = ${accountId}
        AND ${notificationTable.type} = 'organization_invitation'
        AND ${notificationTable.actorIds} =
          ARRAY[${organizationActorId}]::uuid[]
      `);
    if (existing[0] != null) return existing[0];

    const rows = await tx
      .insert(notificationTable)
      .values({
        id: generateUuidV7(),
        accountId,
        type: "organization_invitation",
        actorIds: [organizationActorId],
      })
      .onConflictDoNothing()
      .returning();
    const inserted = rows[0];
    if (inserted != null) {
      await sendInsertedNotificationPush(tx, inserted, organizationActorId);
    }
    return inserted;
  });
}

export async function createOrganizationConversionRequestNotification(
  db: NotificationDatabase,
  adminAccountId: Uuid,
  convertingActorId: Uuid,
  requestId: Uuid,
): Promise<Notification | undefined> {
  const existing = await db.query.notificationTable.findFirst({
    where: {
      accountId: adminAccountId,
      type: "organization_conversion_request",
      organizationConversionRequestId: requestId,
    },
  });
  if (existing != null) return existing;

  const rows = await db
    .insert(notificationTable)
    .values({
      id: generateUuidV7(),
      accountId: adminAccountId,
      type: "organization_conversion_request",
      actorIds: [convertingActorId],
      organizationConversionRequestId: requestId,
    })
    .onConflictDoNothing()
    .returning();
  const inserted = rows[0];
  if (inserted != null) {
    await sendInsertedNotificationPush(db, inserted, convertingActorId);
    return inserted;
  }
  return await db.query.notificationTable.findFirst({
    where: {
      accountId: adminAccountId,
      type: "organization_conversion_request",
      organizationConversionRequestId: requestId,
    },
  });
}

/**
 * Creates the single notification for one account's share of a committed
 * invitation distribution. A null actor means the distribution was automatic
 * or a bulk regeneration, so the notification is system-authored and there is
 * no push sender to name. The unique index on
 * `(accountId, type, invitationDistributionId)` makes repeated calls for the
 * same distribution harmless.
 *
 * This function only persists the row. Callers that own the surrounding
 * transaction must send the push after commit with `sendNotificationPush`;
 * doing it here would hold row locks across network calls and could deliver a
 * push for a transaction that later rolls back.
 */
export async function createInvitationGrantedNotification(
  db: NotificationDatabase,
  accountId: Uuid,
  distributionId: Uuid,
  actorId: Uuid | null,
  amount: number,
  created?: Date | null,
): Promise<Notification | undefined> {
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new RangeError("INVALID_AMOUNT");
  }
  const rows = await db
    .insert(notificationTable)
    .values({
      id: generateUuidV7(),
      accountId,
      type: "invitation_granted",
      actorIds: actorId == null ? [] : [actorId],
      invitationDistributionId: distributionId,
      invitationAmount: amount,
      ...(created == null ? {} : { created }),
    })
    .onConflictDoNothing()
    .returning();
  return rows[0];
}

/**
 * Creates a follow notification when a user follows another user.
 * @param db Database instance
 * @param followeeAccountId The ID of the user being followed
 * @param follower The user who is following
 * @param pushContext Optional transaction context for deferring push until commit
 * @returns The created notification record or undefined if creation failed
 */
export function createFollowNotification(
  db: Database,
  followeeAccountId: Uuid,
  follower: Actor,
  created?: Date | null,
  pushContext?: NotificationPushContext,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    followeeAccountId,
    "follow",
    null,
    follower.id,
    created,
    undefined,
    pushContext,
  );
}

/**
 * Creates a mention notification when a user is mentioned in a post.
 * @param db Database instance
 * @param mentionedAccountId The ID of the account that was mentioned
 * @param post The post where the mention occurred
 * @param mentioningActor The actor who mentioned the user
 * @returns The created notification record or undefined if creation failed
 */
export function createMentionNotification(
  db: Database,
  mentionedAccountId: Uuid,
  post: Post,
  mentioningActor: Actor,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    mentionedAccountId,
    "mention",
    post,
    mentioningActor.id,
    post.published,
  );
}

/**
 * Creates a reply notification when a user replies to a post.
 * @param db Database instance
 * @param originalPostAuthorAccountId The ID of the account that authored the original post
 * @param replyPost The reply post
 * @param replyAuthor The actor who created the reply
 * @returns The created notification record or undefined if creation failed
 */
export function createReplyNotification(
  db: Database,
  originalPostAuthorAccountId: Uuid,
  replyPost: Post,
  replyAuthor: Actor,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    originalPostAuthorAccountId,
    "reply",
    replyPost,
    replyAuthor.id,
    replyPost.published,
  );
}

/**
 * Creates a share notification when a user shares a post.
 * @param db Database instance
 * @param originalPostAuthorAccountId The ID of the account that authored the original post
 * @param sharedPost The shared post (the post that was shared)
 * @param sharingActor The actor who shared the post
 * @returns The created notification record or undefined if creation failed
 */
export function createShareNotification(
  db: Database,
  originalPostAuthorAccountId: Uuid,
  sharedPost: Post,
  sharingActor: Actor,
  created?: Date | null,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    originalPostAuthorAccountId,
    "share",
    sharedPost,
    sharingActor.id,
    created,
  );
}

/**
 * Creates a quote notification when a user quotes a post.
 * @param db Database instance
 * @param originalPostAuthorAccountId The ID of the account that authored the original post
 * @param quotePost The quote post
 * @param quotingActor The actor who quoted the post
 * @returns The created notification record or undefined if creation failed
 */
export function createQuoteNotification(
  db: Database,
  originalPostAuthorAccountId: Uuid,
  quotePost: Post,
  quotingActor: Actor,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    originalPostAuthorAccountId,
    "quote",
    quotePost,
    quotingActor.id,
    quotePost.published,
  );
}

export function createSharedPostUpdatedNotification(
  db: Database,
  sharingAccountId: Uuid,
  updatedPost: Pick<Post, "id" | "updated">,
  updatingActor: Actor,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    sharingAccountId,
    "shared_post_updated",
    updatedPost,
    updatingActor.id,
    updatedPost.updated,
  );
}

export function createQuotedPostUpdatedNotification(
  db: Database,
  quotingAccountId: Uuid,
  updatedPost: Pick<Post, "id" | "updated">,
  updatingActor: Actor,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    quotingAccountId,
    "quoted_post_updated",
    updatedPost,
    updatingActor.id,
    updatedPost.updated,
  );
}

export function createReactNotification(
  db: Database,
  postAuthorAccountId: Uuid,
  post: Post,
  reactingActor: Actor,
  emoji: string | CustomEmoji,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    postAuthorAccountId,
    "react",
    post,
    reactingActor.id,
    null,
    emoji,
  );
}

export function createPollEndedNotification(
  db: Database,
  accountId: Uuid,
  pollPost: Pick<Post, "id">,
  pollAuthor: Actor,
  created?: Date | null,
): Promise<Notification | undefined> {
  return createNotification(
    db,
    accountId,
    "poll_ended",
    pollPost,
    pollAuthor.id,
    created,
  );
}

export async function deleteNotification(
  db: Database,
  accountId: Uuid,
  type: NotificationType,
  postId: Uuid | null,
  actorId: Uuid,
  emoji?: string | CustomEmoji | null,
): Promise<Notification | undefined> {
  try {
    if (type === "follow") {
      return await runInTransaction(db, async (tx) => {
        const rows = await tx
          .select()
          .from(notificationTable)
          .where(
            and(
              eq(notificationTable.accountId, accountId),
              eq(notificationTable.type, "follow"),
              sql`${actorId} = ANY(${notificationTable.actorIds})`,
            ),
          );
        if (rows.length < 1) return undefined;

        await tx.delete(notificationTable).where(
          inArray(
            notificationTable.id,
            rows.map((row) => row.id),
          ),
        );

        // Older versions merged follow notifications into actor arrays. Split
        // any survivors into the current one-actor-per-row shape before
        // inserting them back: updating [removed, survivor] to [survivor]
        // can collide with an existing singleton row under the partial unique
        // index on (account_id, actor_ids).
        const survivors = new Map<Uuid, Date>();
        for (const row of rows) {
          for (const remainingActorId of row.actorIds) {
            if (remainingActorId === actorId) continue;
            const previousCreated = survivors.get(remainingActorId);
            if (previousCreated == null || previousCreated < row.created) {
              survivors.set(remainingActorId, row.created);
            }
          }
        }
        if (survivors.size > 0) {
          await tx
            .insert(notificationTable)
            .values(
              [...survivors].map(([remainingActorId, created]) => ({
                id: generateUuidV7(),
                accountId,
                type: "follow" as const,
                actorIds: [remainingActorId],
                created,
              })),
            )
            .onConflictDoNothing();
        }
        return rows[0];
      });
    }

    const deletedExact = await db
      .delete(notificationTable)
      .where(
        and(
          eq(notificationTable.accountId, accountId),
          eq(notificationTable.type, type),
          postId == null
            ? isNull(notificationTable.postId)
            : eq(notificationTable.postId, postId),
          emoji == null
            ? undefined
            : typeof emoji === "string"
              ? eq(notificationTable.emoji, emoji)
              : eq(notificationTable.customEmojiId, emoji.id),
          sql`${notificationTable.actorIds} = ARRAY[${actorId}]::uuid[]`,
        ),
      )
      .returning();
    if (deletedExact[0] != null) return deletedExact[0];

    const updated = await db
      .update(notificationTable)
      .set({
        actorIds: sql`array_remove(${notificationTable.actorIds}, ${actorId})`,
      })
      .where(
        and(
          eq(notificationTable.accountId, accountId),
          eq(notificationTable.type, type),
          postId == null
            ? isNull(notificationTable.postId)
            : eq(notificationTable.postId, postId),
          emoji == null
            ? undefined
            : typeof emoji === "string"
              ? eq(notificationTable.emoji, emoji)
              : eq(notificationTable.customEmojiId, emoji.id),
          sql`${actorId} = ANY(${notificationTable.actorIds})`,
        ),
      )
      .returning();
    const isActorIdsEmpty = isNull(
      sql`array_length(${notificationTable.actorIds}, 1)`,
    );
    const deleted = await db
      .delete(notificationTable)
      .where(
        and(
          eq(notificationTable.accountId, accountId),
          eq(notificationTable.type, type),
          postId == null
            ? isNull(notificationTable.postId)
            : eq(notificationTable.postId, postId),
          emoji == null
            ? undefined
            : typeof emoji === "string"
              ? eq(notificationTable.emoji, emoji)
              : eq(notificationTable.customEmojiId, emoji.id),
          isActorIdsEmpty,
        ),
      )
      .returning();
    return deleted.length > 0 ? deleted[0] : updated[0];
  } catch (error) {
    logger.error("Failed to delete notification: {error}", { error });
    return undefined;
  }
}

export function deleteFollowNotification(
  db: Database,
  followeeAccountId: Uuid,
  follower: Actor,
): Promise<Notification | undefined> {
  return deleteNotification(db, followeeAccountId, "follow", null, follower.id);
}

export function deleteShareNotification(
  db: Database,
  originalPostAuthorAccountId: Uuid,
  sharedPost: Post,
  sharingActor: Actor,
): Promise<Notification | undefined> {
  return deleteNotification(
    db,
    originalPostAuthorAccountId,
    "share",
    sharedPost.id,
    sharingActor.id,
  );
}

export function deleteReactNotification(
  db: Database,
  postAuthorAccountId: Uuid,
  post: Post,
  reactingActor: Actor,
  emoji: string | CustomEmoji,
): Promise<Notification | undefined> {
  return deleteNotification(
    db,
    postAuthorAccountId,
    "react",
    post.id,
    reactingActor.id,
    emoji,
  );
}

/**
 * Gets all notifications for an account.
 * @param db Database instance
 * @param accountId The account ID to get notifications for
 * @param before Date to filter notifications before this time
 * @param limit Maximum number of notifications to return
 * @param offset Offset for pagination
 * @returns Array of notifications with their related posts and account information
 */
export function getNotifications(
  db: Database,
  accountId: Uuid,
  before: Date,
  limit = 20,
  offset = 0,
): Promise<
  (Notification & {
    post: (Post & { actor: Actor & { instance: Instance } }) | null;
    account: Account;
    customEmoji: CustomEmoji | null;
  })[]
> {
  return db.query.notificationTable.findMany({
    where: {
      accountId,
      created: { lte: before },
    },
    limit,
    offset,
    orderBy: (notification, { desc }) => [desc(notification.created)],
    with: {
      post: {
        with: {
          actor: {
            with: { instance: true },
          },
        },
      },
      account: true,
      customEmoji: true,
    },
  });
}

/**
 * Get notification actors (the users who triggered the notification)
 * Since we can't define a relation on an array field, we need to fetch them separately
 * @param db Database instance
 * @param actorIds Array of actor IDs
 * @returns Array of actors who triggered the notification
 */
export function getNotificationActors(
  db: Database,
  actorIds: Uuid[],
): Promise<Actor[]> {
  if (actorIds.length === 0) return Promise.resolve([]);

  return db.query.actorTable.findMany({
    where: { id: { in: actorIds } },
  });
}

/**
 * Drops a removed organization member's outstanding "original changed"
 * notifications for that organization's articles.
 *
 * Losing posting authority removes the ability to act on them, and their
 * language lists point at private translation work the member may no longer
 * read. The organization's management list still shows the review need.
 */
export async function deleteTranslationReviewNotificationsForMember(
  db: Database | Transaction,
  organizationAccountId: Uuid,
  memberAccountId: Uuid,
): Promise<void> {
  await db.delete(notificationTable).where(
    and(
      eq(notificationTable.accountId, memberAccountId),
      eq(notificationTable.type, "article_translation_source_changed"),
      sql`${notificationTable.postId} IN (
        SELECT p.id
        FROM post p
        JOIN article_source s ON s.id = p.article_source_id
        WHERE s.account_id = ${organizationAccountId}
      )`,
    ),
  );
}
