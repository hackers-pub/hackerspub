import { getLogger } from "@logtape/logtape";
import { and, eq, gt, inArray, isNotNull, or } from "drizzle-orm";
import type Keyv from "keyv";
import type { Database } from "./db.ts";
import { isActorBanned } from "./moderation.ts";
import {
  accountTable,
  actorTable,
  pushNotificationTargetTable,
} from "./schema.ts";
import { getSession, sessionMatchesAccount } from "./session.ts";
import type { Uuid } from "./uuid.ts";

// Kept apart from push.ts: moderation.ts transitively imports the push
// delivery modules, which read push.ts exports during module evaluation.
const logger = getLogger(["hackerspub", "models", "push"]);

export interface PruneSessionBoundPushTargetsOptions {
  /** Maximum number of targets examined per query.  Defaults to 500. */
  readonly batchSize?: number;
  readonly now?: Date;
}

export interface PruneSessionBoundPushTargetsResult {
  /** Session-bound APNs targets examined. */
  readonly scanned: number;
  /** Targets deleted because their session can no longer authenticate. */
  readonly deleted: number;
}

/**
 * Removes session-bound APNs targets whose registering session has ended.
 * Sessions expire silently in the key-value store, so this sweep catches
 * sessions that were not ended through an explicit code path.  A target is
 * deleted when its session is missing, belongs to a different account, or
 * would be rejected by GraphQL authentication (account missing, session no
 * longer matching the account, or the account's actor banned).
 */
export async function prunePushNotificationTargetsForEndedSessions(
  db: Database,
  kv: Keyv,
  options: PruneSessionBoundPushTargetsOptions = {},
): Promise<PruneSessionBoundPushTargetsResult> {
  const batchSize = options.batchSize ?? 500;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a positive integer.");
  }
  const now = options.now ?? new Date();
  let scanned = 0;
  let deleted = 0;
  let cursor: Uuid | undefined;
  while (true) {
    const targets = await db
      .select({
        id: pushNotificationTargetTable.id,
        accountId: pushNotificationTargetTable.accountId,
        sessionId: pushNotificationTargetTable.sessionId,
      })
      .from(pushNotificationTargetTable)
      .where(
        and(
          eq(pushNotificationTargetTable.service, "apns"),
          isNotNull(pushNotificationTargetTable.sessionId),
          cursor == null
            ? undefined
            : gt(pushNotificationTargetTable.id, cursor),
        ),
      )
      .orderBy(pushNotificationTargetTable.id)
      .limit(batchSize);
    if (targets.length < 1) break;
    scanned += targets.length;
    cursor = targets[targets.length - 1].id;

    const sessionIds = [...new Set(targets.map((target) => target.sessionId!))];
    const sessions = new Map(
      await Promise.all(
        sessionIds.map(
          async (sessionId) =>
            [sessionId, await getSession(kv, sessionId)] as const,
        ),
      ),
    );
    const accountIds = [...new Set(targets.map((target) => target.accountId))];
    const accounts = new Map(
      (
        await db
          .select({
            id: accountTable.id,
            kind: accountTable.kind,
            emailLoginEnabled: accountTable.emailLoginEnabled,
            emailSessionGeneration: accountTable.emailSessionGeneration,
            suspended: actorTable.suspended,
            suspendedUntil: actorTable.suspendedUntil,
          })
          .from(accountTable)
          .innerJoin(actorTable, eq(actorTable.accountId, accountTable.id))
          .where(inArray(accountTable.id, accountIds))
      ).map((account) => [account.id, account] as const),
    );

    const ended = targets.filter((target) => {
      const session = sessions.get(target.sessionId!);
      const account = accounts.get(target.accountId);
      return (
        session == null ||
        account == null ||
        session.accountId !== target.accountId ||
        !sessionMatchesAccount(session, account) ||
        isActorBanned(account, now)
      );
    });
    if (ended.length > 0) {
      // Match the observed session and account as well, so a token that was
      // re-registered by a live session in the meantime is kept.
      const rows = await db
        .delete(pushNotificationTargetTable)
        .where(
          or(
            ...ended.map((target) =>
              and(
                eq(pushNotificationTargetTable.id, target.id),
                eq(pushNotificationTargetTable.service, "apns"),
                eq(pushNotificationTargetTable.sessionId, target.sessionId!),
                eq(pushNotificationTargetTable.accountId, target.accountId),
              ),
            ),
          ),
        )
        .returning({ id: pushNotificationTargetTable.id });
      deleted += rows.length;
    }
    if (targets.length < batchSize) break;
  }
  const message =
    "Pruned {deleted} of {scanned} session-bound APNs push target(s).";
  if (deleted > 0) logger.info(message, { deleted, scanned });
  else logger.debug(message, { deleted, scanned });
  return { scanned, deleted };
}
