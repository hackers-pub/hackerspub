import { getLogger } from "@logtape/logtape";
import { and, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import type Keyv from "keyv";
import type { Database } from "./db.ts";
import { isActorBanned } from "./moderation.ts";
import {
  deletePushNotificationTargetsForSession,
  registerPushNotificationTarget,
  type RegisterPushNotificationTargetInput,
} from "./push.ts";
import {
  accountTable,
  actorTable,
  type PushNotificationTarget,
  pushNotificationTargetTable,
} from "./schema.ts";
import {
  deleteSession,
  EXPIRATION,
  getSession,
  type Session,
  sessionMatchesAccount,
} from "./session.ts";
import { withSessionQueryErrorsRedacted } from "./session-query-error.ts";
import type { Uuid } from "./uuid.ts";

// Kept apart from push.ts: moderation.ts transitively imports the push
// delivery modules, which read push.ts exports during module evaluation.
const logger = getLogger(["hackerspub", "models", "push"]);

export type SessionPushNotificationTargetRegistration =
  | { readonly status: "registered"; readonly target: PushNotificationTarget }
  /** The input could not be normalized into a target. */
  | { readonly status: "invalid" }
  /** The registering session ended while the request was in flight. */
  | { readonly status: "session_ended" };

class SessionEndedError extends Error {
  public constructor() {
    super("The registering session has ended.");
    this.name = "SessionEndedError";
  }
}

/**
 * Loads what GraphQL authentication needs to decide whether a session of each
 * account may still authenticate.
 */
async function selectSessionAccounts(db: Database, accountIds: Uuid[]) {
  return await db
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
    .where(inArray(accountTable.id, accountIds));
}

type SessionAccount = Awaited<ReturnType<typeof selectSessionAccounts>>[number];

/**
 * The latest moment `session` can still exist.  `createSession()` stores a
 * session for {@link EXPIRATION} from when it writes it, and callers may pass
 * an earlier `created`, so `created + EXPIRATION` is never later than the
 * session's real expiry in the key-value store (it may be slightly earlier).
 * Returns `undefined` when `created` is not a valid time.
 */
function getSessionExpires(
  session: Pick<Session, "created">,
): Date | undefined {
  // Persistent Keyv adapters deserialize Date values as ISO strings.
  const created = new Date(session.created).getTime();
  if (!Number.isFinite(created)) return undefined;
  const expires = new Date(created + EXPIRATION.total("millisecond"));
  return Number.isFinite(expires.getTime()) ? expires : undefined;
}

/**
 * Whether `session` would still pass GraphQL authentication as `accountId`
 * (see `createYogaServer()` in graphql/server.ts): the account exists, the
 * session matches it (including the legacy email-session generation default),
 * and the account's actor is not banned.
 */
function sessionCanAuthenticate(
  session: Session | undefined,
  accountId: Uuid,
  account: SessionAccount | undefined,
  now: Date,
): boolean {
  return (
    session != null &&
    account != null &&
    session.accountId === accountId &&
    sessionMatchesAccount(session, account) &&
    !isActorBanned(account, now)
  );
}

/**
 * Registers a push notification target on behalf of an authenticated login
 * session.  APNs targets are bound to `session` together with its expiry
 * (`created` plus the session lifetime), past which APNs delivery skips the
 * target even though nothing ended the session explicitly; a session whose
 * `created` is not a valid time cannot bind a target and is reported as
 * `session_ended`.  Before the write commits the session is checked again the
 * way GraphQL authentication checks it: if it was signed out, revoked, or
 * invalidated, or can no longer authenticate (for example its email-session
 * generation was bumped or the actor was banned) after the request
 * authenticated, the write is rolled back and `session_ended` is returned.
 * Rolling back (rather than deleting afterwards) keeps a registration of the
 * same token by another, live session intact.
 *
 * The registration transaction locks the account row (`select ... for
 * update`) before writing, and performs the re-check while holding that lock.
 * Session-ending code paths go through {@link endSessionAndDeletePushTargets},
 * which takes the same account row lock before deleting the session's targets
 * and only then deletes the session from the key-value store.  A plain
 * `DELETE` would not wait for this transaction's uncommitted insert, so the
 * lock is what serializes the two: if registration locks first, session end
 * waits for it to commit and then deletes the committed target; if session
 * end locks first, the session is gone by the time registration re-checks it
 * and the write is rolled back.  Either way a target never outlives an
 * explicitly ended session.  Silently expired sessions are covered by the
 * stored expiry and removed by
 * {@link prunePushNotificationTargetsForEndedSessions}.
 */
export async function registerPushNotificationTargetForSession(
  db: Database,
  kv: Keyv,
  session: Pick<Session, "id" | "accountId" | "created">,
  input: RegisterPushNotificationTargetInput,
): Promise<SessionPushNotificationTargetRegistration> {
  // FCM and Web Push targets are not bound to sessions.
  let binding:
    | { sessionId: Uuid; sessionExpires: Date }
    | { sessionId: null; sessionExpires: null } = {
    sessionId: null,
    sessionExpires: null,
  };
  if (input.service === "apns") {
    const sessionExpires = getSessionExpires(session);
    if (sessionExpires == null) {
      logger.warn(
        "A session of account {accountId} has no valid creation time, so " +
          "its expiry is unknown; refusing to bind an APNs push target to it.",
        // The session ID is a bearer credential, so it is not logged.
        { accountId: session.accountId },
      );
      return { status: "session_ended" };
    }
    binding = { sessionId: session.id, sessionExpires };
  }
  let target: PushNotificationTarget | undefined;
  try {
    target = await registerPushNotificationTarget(
      db,
      session.accountId,
      input,
      {
        ...binding,
        async beforeCommit(tx, written) {
          // FCM and Web Push targets are not bound to sessions.
          if (written.service !== "apns") return;
          const current = await getSession(kv, session.id);
          // Read through the registration transaction, which holds the
          // account row lock, so the account row (kind, email login, session
          // generation) cannot change under the check.  The actor row is not
          // locked: a ban committing after this read is left to the prune
          // sweep and to authentication, which invalidates the session.
          const [account] =
            current == null
              ? []
              : await selectSessionAccounts(tx, [session.accountId]);
          if (
            !sessionCanAuthenticate(
              current,
              session.accountId,
              account,
              new Date(),
            )
          ) {
            throw new SessionEndedError();
          }
        },
      },
    );
  } catch (error) {
    if (!(error instanceof SessionEndedError)) throw error;
    logger.info(
      "A session of account {accountId} ended while registering an APNs " +
        "push target; the registration was rolled back.",
      // The session ID is a bearer credential, so it is not logged.
      { accountId: session.accountId },
    );
    return { status: "session_ended" };
  }
  if (target == null) return { status: "invalid" };
  return { status: "registered", target };
}

/**
 * Ends a login session together with its session-bound APNs targets, in one
 * transaction: it locks the session's account row (the lock that
 * {@link registerPushNotificationTargetForSession} takes), deletes the
 * session's APNs targets, and deletes the session from the key-value store as
 * the last step before committing.
 *
 * If deleting the targets or the session fails, the transaction rolls back and
 * the error propagates: the session and its targets both remain, so ending the
 * session can be retried.  (Should the commit itself fail after the session was
 * deleted, the orphaned targets are removed by
 * {@link prunePushNotificationTargetsForEndedSessions}.)
 *
 * A failed session delete must not look like an absent session.  Keyv
 * adapters such as `@keyv/redis` report a delete failure by emitting `error`
 * on the store (which `Keyv` re-emits on itself) and resolving `false`, the
 * same result as for a missing key, unless errors are configured to throw.  So
 * `error` is listened for on `kv` while the session is deleted; if any error
 * is emitted meanwhile (including one from an unrelated concurrent operation
 * on the same `Keyv` instance, which errs on the side of retrying), the
 * transaction rolls back and an error is thrown.
 * @returns Whether the session was present in the key-value store and deleted.
 *          The session's targets are deleted either way.
 * @throws When deleting the targets or the session fails.  Query errors are
 *         redacted so that they do not contain the session ID.
 */
export async function endSessionAndDeletePushTargets(
  db: Database,
  kv: Keyv,
  session: Pick<Session, "id" | "accountId">,
): Promise<boolean> {
  return await withSessionQueryErrorsRedacted(() =>
    db.transaction(async (tx) => {
      await tx.execute(
        sql`select id from "account" where id = ${session.accountId} for update`,
      );
      await deletePushNotificationTargetsForSession(tx, session.id);
      const sessionErrors: unknown[] = [];
      const onSessionError = (error: unknown) => {
        sessionErrors.push(error);
      };
      // Structural test doubles of `Keyv` may lack the event methods; a real
      // `Keyv` always has them.
      const listening =
        typeof kv.on === "function" && typeof kv.off === "function";
      if (listening) kv.on("error", onSessionError);
      let deleted: boolean;
      try {
        deleted = await deleteSession(kv, session.id);
      } finally {
        if (listening) kv.off("error", onSessionError);
      }
      if (sessionErrors.length > 0) {
        // Deliberately without the session ID, which is a bearer credential.
        throw new Error(
          `The key-value store reported ${sessionErrors.length} error(s) ` +
            `while deleting a session of account ${session.accountId}; the ` +
            "session and its push notification targets were kept.",
          { cause: sessionErrors[0] },
        );
      }
      return deleted;
    }),
  );
}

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
 * deleted when its stored session expiry has passed or is missing (APNs
 * delivery already skips such targets), or when its session is missing,
 * belongs to a different account, or would be rejected by GraphQL
 * authentication (account missing, session no longer matching the account,
 * or the account's actor banned).
 *
 * A failed session read must not look like a missing session.  Keyv adapters
 * such as `@keyv/redis` report a read failure by emitting `error` on the store
 * (which `Keyv` re-emits on itself) and resolving `undefined`, unless errors
 * are configured to throw.  The sweep therefore listens for `error` on `kv`
 * while reading each page's sessions; if any error is emitted meanwhile
 * (including one from an unrelated concurrent operation on the same `Keyv`
 * instance, which errs on the side of keeping targets), nothing from that
 * page is deleted and the sweep stops by throwing.  Deletions made for
 * earlier, cleanly read pages stand.
 */
export async function prunePushNotificationTargetsForEndedSessions(
  db: Database,
  kv: Keyv,
  options: PruneSessionBoundPushTargetsOptions = {},
): Promise<PruneSessionBoundPushTargetsResult> {
  // The sweep's queries bind session IDs, so keep them out of query errors.
  return await withSessionQueryErrorsRedacted(() =>
    pruneEndedSessionTargets(db, kv, options),
  );
}

async function pruneEndedSessionTargets(
  db: Database,
  kv: Keyv,
  options: PruneSessionBoundPushTargetsOptions,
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
        sessionExpires: pushNotificationTargetTable.sessionExpires,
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
    const sessionErrors: unknown[] = [];
    const onSessionError = (error: unknown) => {
      sessionErrors.push(error);
    };
    kv.on("error", onSessionError);
    let sessions: Map<Uuid, Session | undefined>;
    try {
      sessions = new Map(
        await Promise.all(
          sessionIds.map(
            async (sessionId) =>
              [sessionId, await getSession(kv, sessionId)] as const,
          ),
        ),
      );
    } finally {
      kv.off("error", onSessionError);
    }
    if (sessionErrors.length > 0) {
      logger.error(
        "The key-value store reported {failures} error(s) while reading " +
          "{sessions} session(s) for pruning session-bound APNs push targets; " +
          "stopped without deleting any of the {targets} target(s) of this " +
          "page ({deleted} deleted from earlier pages): {error}",
        {
          failures: sessionErrors.length,
          targets: targets.length,
          sessions: sessionIds.length,
          deleted,
          scanned,
          error: sessionErrors[0],
        },
      );
      throw new Error(
        `The key-value store reported ${sessionErrors.length} error(s) while ` +
          "reading sessions for pruning session-bound APNs push targets; " +
          "stopped without deleting this page's targets " +
          `(${deleted} target(s) deleted from earlier pages).`,
        { cause: sessionErrors[0] },
      );
    }
    const accountIds = [...new Set(targets.map((target) => target.accountId))];
    const accounts = new Map(
      (await selectSessionAccounts(db, accountIds)).map(
        (account) => [account.id, account] as const,
      ),
    );

    const ended = targets.filter(
      (target) =>
        // Targets bound before expiries were stored are never delivered to.
        target.sessionExpires == null ||
        target.sessionExpires <= now ||
        !sessionCanAuthenticate(
          sessions.get(target.sessionId!),
          target.accountId,
          accounts.get(target.accountId),
          now,
        ),
    );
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
