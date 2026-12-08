import assert from "node:assert";
import { EventEmitter } from "node:events";
import test from "node:test";
import { inspect } from "node:util";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { DrizzleQueryError, eq, is, sql } from "drizzle-orm";
import Keyv from "keyv";
import type { Database, Transaction } from "./db.ts";
import {
  deletePushNotificationTargetsForSession,
  registerPushNotificationTarget,
} from "./push.ts";
import {
  endSessionAndDeletePushTargets,
  prunePushNotificationTargetsForEndedSessions,
  registerPushNotificationTargetForSession,
} from "./push-session.ts";
import {
  accountTable,
  actorTable,
  pushNotificationTargetTable,
} from "./schema.ts";
import {
  createSession,
  deleteSession,
  EXPIRATION,
  getSession,
} from "./session.ts";
import { generateUuidV7, type Uuid } from "./uuid.ts";
import { db } from "../test/database.ts";
import {
  createTestKv,
  insertAccountWithActor,
  withRollback,
  withExclusiveTestDatabase,
} from "../test/postgres.ts";

/** An expiry for session-bound targets that lasts beyond the test run. */
const liveSessionExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

function apnsToken(seed: number): string {
  return seed.toString(16).padStart(2, "0").repeat(32);
}

const webSubscription = {
  endpoint: "https://push.example/session/endpoint",
  p256dh:
    "BAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
  auth: "AgICAgICAgICAgICAgICAg",
  expirationTime: null,
};

test("registerPushNotificationTargetForSession() returns the target while the session lives", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessionlive",
      name: "Push Session Live",
      email: "pushsessionlive@example.com",
    });
    // Sessions may be stored with an earlier creation time than the moment
    // they are written (e.g. sign-in by an emailed token), so the stored
    // expiry must follow the session rather than the registration time.
    const session = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
      created: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    });
    const sessionExpires = new Date(
      session.created.getTime() + EXPIRATION.total("millisecond"),
    );
    const result = await registerPushNotificationTargetForSession(
      tx,
      kv,
      session,
      { service: "apns", token: apnsToken(1), apnsEnvironment: "sandbox" },
    );
    assert.equal(result.status, "registered");
    assert.ok(result.status === "registered");
    assert.equal(result.target.sessionId, session.id);
    assert.deepEqual(result.target.sessionExpires, sessionExpires);
    assert.equal(result.target.apnsEnvironment, "sandbox");
    assert.deepEqual(
      await registerPushNotificationTargetForSession(tx, kv, session, {
        service: "apns",
        token: "not-a-token",
      }),
      { status: "invalid" },
    );

    // Persistent key-value stores hand `created` back as an ISO string.
    const deserialized = await registerPushNotificationTargetForSession(
      tx,
      kv,
      { ...session, created: session.created.toISOString() as never },
      { service: "apns", token: apnsToken(2) },
    );
    assert.ok(deserialized.status === "registered");
    assert.deepEqual(deserialized.target.sessionExpires, sessionExpires);

    // A session whose expiry cannot be known does not bind a target.
    assert.deepEqual(
      await registerPushNotificationTargetForSession(
        tx,
        kv,
        { ...session, created: "not a date" as never },
        { service: "apns", token: apnsToken(3) },
      ),
      { status: "session_ended" },
    );

    const fcm = await registerPushNotificationTargetForSession(
      tx,
      kv,
      session,
      { service: "fcm", token: "fcm-session-live" },
    );
    assert.ok(fcm.status === "registered");
    assert.equal(fcm.target.sessionId, null);
    assert.equal(fcm.target.sessionExpires, null);

    // Another session re-registering the token takes over its binding,
    // including the expiry.
    const other = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    const rebound = await registerPushNotificationTargetForSession(
      tx,
      kv,
      other,
      { service: "apns", token: apnsToken(1) },
    );
    assert.ok(rebound.status === "registered");
    assert.deepEqual(
      await tx
        .select({
          sessionId: pushNotificationTargetTable.sessionId,
          sessionExpires: pushNotificationTargetTable.sessionExpires,
        })
        .from(pushNotificationTargetTable)
        .where(eq(pushNotificationTargetTable.token, apnsToken(1))),
      [
        {
          sessionId: other.id,
          sessionExpires: new Date(
            other.created.getTime() + EXPIRATION.total("millisecond"),
          ),
        },
      ],
    );
  });
});

test("registerPushNotificationTargetForSession() removes the target when the session was revoked mid-request", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessionrace",
      name: "Push Session Race",
      email: "pushsessionrace@example.com",
    });
    const other = await insertAccountWithActor(tx, {
      username: "pushsessionraceother",
      name: "Push Session Race Other",
      email: "pushsessionraceother@example.com",
    });
    const revoked = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    // The request authenticated with `revoked`; revocation (session deletion
    // followed by target deletion) then completes before the target write.
    await deleteSession(kv, revoked.id);
    await deletePushNotificationTargetsForSession(tx, revoked.id);
    assert.deepEqual(
      await registerPushNotificationTargetForSession(tx, kv, revoked, {
        service: "apns",
        token: apnsToken(1),
      }),
      { status: "session_ended" },
    );

    // Revocation deletes the session, and the target deletion is still
    // pending when the target write commits and the session is checked again.
    const midway = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    const midwayKv = {
      ...kv,
      async get(key: string) {
        if (key === `session/${midway.id}`) await deleteSession(kv, midway.id);
        return await kv.get(key);
      },
    } as typeof kv;
    assert.deepEqual(
      await registerPushNotificationTargetForSession(tx, midwayKv, midway, {
        service: "apns",
        token: apnsToken(2),
      }),
      { status: "session_ended" },
    );

    // A session id now owned by another account does not keep the target.
    const reassigned = await createSession(kv, {
      accountId: other.account.id,
      authenticationMethod: "passkey",
    });
    assert.deepEqual(
      await registerPushNotificationTargetForSession(
        tx,
        kv,
        { id: reassigned.id, accountId: account.id, created: new Date() },
        { service: "apns", token: apnsToken(3) },
      ),
      { status: "session_ended" },
    );

    const rows = await tx
      .select({ token: pushNotificationTargetTable.token })
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.accountId, account.id));
    assert.deepEqual(rows, []);

    // Targets that are not bound to sessions are unaffected by the check.
    const fcm = await registerPushNotificationTargetForSession(
      tx,
      kv,
      revoked,
      {
        service: "fcm",
        token: "fcm-session-race",
      },
    );
    assert.equal(fcm.status, "registered");
  });
});

test("registerPushNotificationTarget() stores the APNs session and environment", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessionstore",
      name: "Push Session Store",
      email: "pushsessionstore@example.com",
    });
    const sessionId = generateUuidV7();

    const defaulted = await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(1) },
      { sessionId, sessionExpires: liveSessionExpires },
    );
    assert.equal(defaulted?.sessionId, sessionId);
    assert.equal(defaulted?.apnsEnvironment, "production");

    const sandbox = await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(2), apnsEnvironment: "sandbox" },
      { sessionId, sessionExpires: liveSessionExpires },
    );
    assert.equal(sandbox?.apnsEnvironment, "sandbox");

    const unbound = await registerPushNotificationTarget(tx, account.id, {
      service: "apns",
      token: apnsToken(3),
    });
    assert.equal(unbound?.sessionId, null);
    assert.equal(unbound?.apnsEnvironment, "production");

    assert.equal(
      await registerPushNotificationTarget(tx, account.id, {
        service: "apns",
        token: apnsToken(4),
        apnsEnvironment: "development" as never,
      }),
      undefined,
    );
  });
});

test("registerPushNotificationTarget() rejects apnsEnvironment for other services", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessionreject",
      name: "Push Session Reject",
      email: "pushsessionreject@example.com",
    });
    const sessionId = generateUuidV7();

    assert.equal(
      await registerPushNotificationTarget(
        tx,
        account.id,
        { service: "fcm", token: "fcm-token", apnsEnvironment: "production" },
        { sessionId, sessionExpires: liveSessionExpires },
      ),
      undefined,
    );
    assert.equal(
      await registerPushNotificationTarget(
        tx,
        account.id,
        {
          service: "web_push",
          subscription: webSubscription,
          apnsEnvironment: "sandbox",
        },
        { sessionId, sessionExpires: liveSessionExpires },
      ),
      undefined,
    );

    const fcm = await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "fcm", token: "fcm-token" },
      { sessionId, sessionExpires: liveSessionExpires },
    );
    assert.equal(fcm?.sessionId, null);
    assert.equal(fcm?.apnsEnvironment, null);
    const webPush = await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "web_push", subscription: webSubscription },
      { sessionId, sessionExpires: liveSessionExpires },
    );
    assert.equal(webPush?.sessionId, null);
    assert.equal(webPush?.apnsEnvironment, null);
  });
});

test("registerPushNotificationTarget() rebinds a re-registered APNs token", async () => {
  await withRollback(async (tx) => {
    const first = await insertAccountWithActor(tx, {
      username: "pushsessionfirst",
      name: "Push Session First",
      email: "pushsessionfirst@example.com",
    });
    const second = await insertAccountWithActor(tx, {
      username: "pushsessionsecond",
      name: "Push Session Second",
      email: "pushsessionsecond@example.com",
    });
    const token = apnsToken(5);
    const firstSession = generateUuidV7();
    const secondSession = generateUuidV7();
    const thirdSession = generateUuidV7();
    const firstExpires = new Date(Date.now() + 60 * 60 * 1000);
    const secondExpires = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const thirdExpires = new Date(Date.now() + 3 * 60 * 60 * 1000);

    await registerPushNotificationTarget(
      tx,
      first.account.id,
      { service: "apns", token, apnsEnvironment: "sandbox" },
      { sessionId: firstSession, sessionExpires: firstExpires },
    );
    const sameAccount = await registerPushNotificationTarget(
      tx,
      first.account.id,
      { service: "apns", token },
      { sessionId: secondSession, sessionExpires: secondExpires },
    );
    assert.equal(sameAccount?.accountId, first.account.id);
    assert.equal(sameAccount?.sessionId, secondSession);
    assert.deepEqual(sameAccount?.sessionExpires, secondExpires);
    assert.equal(sameAccount?.apnsEnvironment, "production");

    const otherAccount = await registerPushNotificationTarget(
      tx,
      second.account.id,
      { service: "apns", token, apnsEnvironment: "sandbox" },
      { sessionId: thirdSession, sessionExpires: thirdExpires },
    );
    assert.equal(otherAccount?.accountId, second.account.id);
    assert.equal(otherAccount?.sessionId, thirdSession);
    assert.deepEqual(otherAccount?.sessionExpires, thirdExpires);
    assert.equal(otherAccount?.apnsEnvironment, "sandbox");

    const rows = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.token, token));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, thirdSession);

    // An unbound re-registration clears the binding and its expiry together.
    const unbound = await registerPushNotificationTarget(
      tx,
      second.account.id,
      {
        service: "apns",
        token,
      },
    );
    assert.equal(unbound?.sessionId, null);
    assert.equal(unbound?.sessionExpires, null);
  });
});

test("deletePushNotificationTargetsForSession() only deletes that session's APNs targets", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessiondelete",
      name: "Push Session Delete",
      email: "pushsessiondelete@example.com",
    });
    const sessionId = generateUuidV7();
    const otherSessionId = generateUuidV7();
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(6) },
      { sessionId, sessionExpires: liveSessionExpires },
    );
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(7) },
      { sessionId: otherSessionId, sessionExpires: liveSessionExpires },
    );
    // Non-APNs rows are never session-bound by the API; force one anyway to
    // prove the service filter.
    await tx.insert(pushNotificationTargetTable).values({
      id: generateUuidV7(),
      accountId: account.id,
      service: "fcm",
      token: "fcm-session-token",
      sessionId,
    });

    assert.equal(
      await deletePushNotificationTargetsForSession(tx, sessionId),
      1,
    );
    const rows = await tx
      .select({
        service: pushNotificationTargetTable.service,
        token: pushNotificationTargetTable.token,
      })
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.accountId, account.id))
      .orderBy(pushNotificationTargetTable.token);
    assert.deepEqual(rows, [
      { service: "apns", token: apnsToken(7) },
      { service: "fcm", token: "fcm-session-token" },
    ]);
  });
});

test("prunePushNotificationTargetsForEndedSessions() removes targets of ended sessions", async () => {
  await withRollback(async (tx) => {
    // The sweep listens for store errors, so it needs a real Keyv instance.
    const kv = new Keyv();
    const owner = await insertAccountWithActor(tx, {
      username: "pushsweepowner",
      name: "Push Sweep Owner",
      email: "pushsweepowner@example.com",
    });
    const other = await insertAccountWithActor(tx, {
      username: "pushsweepother",
      name: "Push Sweep Other",
      email: "pushsweepother@example.com",
    });
    const rotated = await insertAccountWithActor(tx, {
      username: "pushsweeprotated",
      name: "Push Sweep Rotated",
      email: "pushsweeprotated@example.com",
    });
    const banned = await insertAccountWithActor(tx, {
      username: "pushsweepbanned",
      name: "Push Sweep Banned",
      email: "pushsweepbanned@example.com",
    });
    const suspended = await insertAccountWithActor(tx, {
      username: "pushsweepsuspended",
      name: "Push Sweep Suspended",
      email: "pushsweepsuspended@example.com",
    });

    const valid = await createSession(kv, {
      accountId: owner.account.id,
      authenticationMethod: "passkey",
    });
    const legacyValid = await createSession(kv, {
      accountId: owner.account.id,
    });
    const foreign = await createSession(kv, {
      accountId: other.account.id,
      authenticationMethod: "passkey",
    });
    const stale = await createSession(kv, {
      accountId: rotated.account.id,
      authenticationMethod: "email",
      emailSessionGeneration: 0,
    });
    await tx
      .update(accountTable)
      .set({ emailSessionGeneration: 1 })
      .where(eq(accountTable.id, rotated.account.id));
    const bannedSession = await createSession(kv, {
      accountId: banned.account.id,
      authenticationMethod: "passkey",
    });
    await tx
      .update(actorTable)
      .set({
        suspended: new Date("2026-01-01T00:00:00Z"),
        suspendedUntil: null,
      })
      .where(eq(actorTable.id, banned.actor.id));
    const suspendedSession = await createSession(kv, {
      accountId: suspended.account.id,
      authenticationMethod: "passkey",
    });
    await tx
      .update(actorTable)
      .set({
        suspended: new Date("2026-01-01T00:00:00Z"),
        suspendedUntil: new Date("2999-01-01T00:00:00Z"),
      })
      .where(eq(actorTable.id, suspended.actor.id));
    const missingSessionId = generateUuidV7();

    const register = (accountId: Uuid, seed: number, sessionId: Uuid) =>
      registerPushNotificationTarget(
        tx,
        accountId,
        { service: "apns", token: apnsToken(seed) },
        { sessionId, sessionExpires: liveSessionExpires },
      );
    await register(owner.account.id, 10, valid.id);
    await register(owner.account.id, 11, legacyValid.id);
    await register(suspended.account.id, 12, suspendedSession.id);
    await register(owner.account.id, 20, missingSessionId);
    await register(owner.account.id, 21, foreign.id);
    await register(rotated.account.id, 22, stale.id);
    await register(banned.account.id, 23, bannedSession.id);
    // Past its stored expiry the session is treated as ended even though the
    // key-value store still returns it; a bound target without an expiry
    // (written before the column existed) is never delivered to either.
    await registerPushNotificationTarget(
      tx,
      owner.account.id,
      { service: "apns", token: apnsToken(24) },
      { sessionId: valid.id, sessionExpires: new Date(Date.now() - 1000) },
    );
    await tx.insert(pushNotificationTargetTable).values({
      id: generateUuidV7(),
      accountId: owner.account.id,
      service: "apns",
      token: apnsToken(25),
      sessionId: valid.id,
    });
    // Unbound APNs targets (legacy rows) are not swept.
    await registerPushNotificationTarget(tx, owner.account.id, {
      service: "apns",
      token: apnsToken(30),
    });
    // FCM and Web Push rows are never swept, even with a stray session id.
    await tx.insert(pushNotificationTargetTable).values([
      {
        id: generateUuidV7(),
        accountId: owner.account.id,
        service: "fcm",
        token: "fcm-sweep-token",
        sessionId: missingSessionId,
      },
      {
        id: generateUuidV7(),
        accountId: owner.account.id,
        service: "web_push",
        endpoint: webSubscription.endpoint,
        p256dh: webSubscription.p256dh,
        auth: webSubscription.auth,
        sessionId: missingSessionId,
      },
    ]);

    const result = await prunePushNotificationTargetsForEndedSessions(tx, kv, {
      batchSize: 2,
    });
    assert.deepEqual(result, { scanned: 9, deleted: 6 });

    const remaining = await tx
      .select({
        service: pushNotificationTargetTable.service,
        token: pushNotificationTargetTable.token,
        endpoint: pushNotificationTargetTable.endpoint,
      })
      .from(pushNotificationTargetTable);
    const identifiers = remaining
      .map((row) => `${row.service}:${row.token ?? row.endpoint}`)
      .sort();
    assert.deepEqual(
      identifiers,
      [
        `apns:${apnsToken(10)}`,
        `apns:${apnsToken(11)}`,
        `apns:${apnsToken(12)}`,
        `apns:${apnsToken(30)}`,
        "fcm:fcm-sweep-token",
        `web_push:${webSubscription.endpoint}`,
      ].sort(),
    );
  });
});

test("registerPushNotificationTargetForSession() keeps a live session's registration when a revoked session's write arrives late", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessionthree",
      name: "Push Session Three",
      email: "pushsessionthree@example.com",
    });
    // A authenticates, then A is revoked before its write reaches the database.
    const a = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    await deleteSession(kv, a.id);
    await deletePushNotificationTargetsForSession(tx, a.id);
    // B registers the same device token successfully in the meantime.
    const b = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    const registered = await registerPushNotificationTargetForSession(
      tx,
      kv,
      b,
      { service: "apns", token: apnsToken(9) },
    );
    assert.equal(registered.status, "registered");
    // A's delayed upsert must not take the token over or remove it.
    assert.deepEqual(
      await registerPushNotificationTargetForSession(tx, kv, a, {
        service: "apns",
        token: apnsToken(9),
        apnsEnvironment: "sandbox",
      }),
      { status: "session_ended" },
    );
    assert.deepEqual(
      await tx
        .select({
          sessionId: pushNotificationTargetTable.sessionId,
          apnsEnvironment: pushNotificationTargetTable.apnsEnvironment,
        })
        .from(pushNotificationTargetTable)
        .where(eq(pushNotificationTargetTable.token, apnsToken(9))),
      [{ sessionId: b.id, apnsEnvironment: "production" }],
    );
  });
});

async function listSessionTargets(database: Database, sessionId: Uuid) {
  return await database
    .select({ token: pushNotificationTargetTable.token })
    .from(pushNotificationTargetTable)
    .where(eq(pushNotificationTargetTable.sessionId, sessionId));
}

/**
 * Counts backends blocked on the account row lock that both APNs registration
 * and session end take (`select id from "account" where id = $1 for update`).
 */
async function countAccountLockWaiters(): Promise<number> {
  const rows = await db.execute<{ count: number }>(sql`
    select count(*)::int as count
    from pg_stat_activity
    where datname = current_database()
      and wait_event_type = 'Lock'
      and cardinality(pg_blocking_pids(pid)) > 0
      and query like '%from "account" where id = % for update%'
  `);
  return rows[0].count;
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function settled(promise: Promise<unknown>): () => boolean {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return () => done;
}

// Committed fixtures on the root database, cleaned explicitly under the shared
// test lock, so registration and session end really race on separate
// connections (READ COMMITTED), as in production.
test("endSessionAndDeletePushTargets() waits for an in-flight registration and deletes its target", async () => {
  await withExclusiveTestDatabase(async () => {
    const { account } = await insertAccountWithActor(db as Transaction, {
      username: "pushsessionendwait",
      name: "Push Session End Wait",
      email: "pushsessionendwait@example.com",
    });
    try {
      const { kv } = createTestKv();
      const session = await createSession(kv, {
        accountId: account.id,
        authenticationMethod: "passkey",
      });
      // Registration passes its session re-check (the session still exists),
      // then pauses before committing while holding the account row lock.
      const checked = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pausingKv = {
        ...kv,
        async get(key: string) {
          const value = await kv.get(key);
          if (key === `session/${session.id}`) {
            checked.resolve();
            await resume.promise;
          }
          return value;
        },
      } as typeof kv;
      const registration = registerPushNotificationTargetForSession(
        db,
        pausingKv,
        session,
        { service: "apns", token: apnsToken(40) },
      );
      try {
        await checked.promise;
        const ending = endSessionAndDeletePushTargets(db, kv, session);
        const endingSettled = settled(ending);
        try {
          await waitUntil(
            async () =>
              endingSettled() || (await countAccountLockWaiters()) > 0,
            "session end neither finished nor waited for the account lock",
          );
          // Without the lock, session end would delete the session, miss the
          // uncommitted target, and finish before the registration commits.
          assert.equal(
            endingSettled(),
            false,
            "session end must wait for the in-flight registration",
          );
        } finally {
          resume.resolve();
        }
        assert.equal((await registration).status, "registered");
        assert.equal(await ending, true);
      } finally {
        resume.resolve();
        await registration.catch(() => undefined);
      }
      assert.deepEqual(await listSessionTargets(db, session.id), []);
      assert.equal(await getSession(kv, session.id), undefined);
    } finally {
      await db.delete(accountTable).where(eq(accountTable.id, account.id));
    }
  });
});

test("registerPushNotificationTargetForSession() waits for a session end in progress and rolls back", async () => {
  await withExclusiveTestDatabase(async () => {
    const { account } = await insertAccountWithActor(db as Transaction, {
      username: "pushsessionendfirst",
      name: "Push Session End First",
      email: "pushsessionendfirst@example.com",
    });
    try {
      const { kv } = createTestKv();
      const session = await createSession(kv, {
        accountId: account.id,
        authenticationMethod: "passkey",
      });
      await registerPushNotificationTarget(
        db,
        account.id,
        { service: "apns", token: apnsToken(41) },
        { sessionId: session.id, sessionExpires: liveSessionExpires },
      );
      // Session end holds the account row lock and has deleted the targets,
      // and pauses right before deleting the session from the store.
      const deleting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pausingKv = {
        ...kv,
        async delete(key: string) {
          deleting.resolve();
          await resume.promise;
          return await kv.delete(key);
        },
      } as typeof kv;
      const ending = endSessionAndDeletePushTargets(db, pausingKv, session);
      try {
        await deleting.promise;
        const registration = registerPushNotificationTargetForSession(
          db,
          kv,
          session,
          { service: "apns", token: apnsToken(42) },
        );
        const registrationSettled = settled(registration);
        try {
          await waitUntil(
            async () =>
              registrationSettled() || (await countAccountLockWaiters()) > 0,
            "registration neither finished nor waited for the account lock",
          );
          assert.equal(
            registrationSettled(),
            false,
            "registration must wait for the session end in progress",
          );
        } finally {
          resume.resolve();
        }
        assert.equal(await ending, true);
        assert.deepEqual(await registration, { status: "session_ended" });
      } finally {
        resume.resolve();
        await ending.catch(() => undefined);
      }
      assert.deepEqual(await listSessionTargets(db, session.id), []);
      assert.equal(await getSession(kv, session.id), undefined);
    } finally {
      await db.delete(accountTable).where(eq(accountTable.id, account.id));
    }
  });
});

/** Makes every `delete` query, including inside transactions, fail. */
function withFailingDeletes<T extends object>(database: T): T {
  return new Proxy(database, {
    get(target, property) {
      if (property === "delete") {
        return () => {
          throw new Error("Simulated database failure.");
        };
      }
      if (property === "transaction") {
        return (
          run: (tx: Transaction) => Promise<unknown>,
          ...rest: unknown[]
        ) =>
          (target as unknown as Database).transaction(
            (tx) => run(withFailingDeletes(tx)),
            ...(rest as []),
          );
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("endSessionAndDeletePushTargets() keeps the session and its targets for a retry when it fails", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessionendfail",
      name: "Push Session End Fail",
      email: "pushsessionendfail@example.com",
    });
    const session = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(43) },
      { sessionId: session.id, sessionExpires: liveSessionExpires },
    );

    // The key-value store fails to delete the session.
    const failingKv = {
      ...kv,
      async delete(key: string): Promise<boolean> {
        throw new Error(`Simulated key-value store failure: ${key}`);
      },
    } as typeof kv;
    await assert.rejects(
      endSessionAndDeletePushTargets(tx, failingKv, session),
      /Simulated key-value store failure/,
    );
    assert.deepEqual(await listSessionTargets(tx, session.id), [
      { token: apnsToken(43) },
    ]);
    assert.equal((await getSession(kv, session.id))?.id, session.id);

    // The database fails to delete the targets.
    await assert.rejects(
      endSessionAndDeletePushTargets(withFailingDeletes(tx), kv, session),
      /Simulated database failure/,
    );
    assert.deepEqual(await listSessionTargets(tx, session.id), [
      { token: apnsToken(43) },
    ]);
    assert.equal((await getSession(kv, session.id))?.id, session.id);

    // Retrying succeeds.
    assert.equal(await endSessionAndDeletePushTargets(tx, kv, session), true);
    assert.deepEqual(await listSessionTargets(tx, session.id), []);
    assert.equal(await getSession(kv, session.id), undefined);
    // Ending an already ended session still deletes leftover targets.
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(44) },
      { sessionId: session.id, sessionExpires: liveSessionExpires },
    );
    assert.equal(await endSessionAndDeletePushTargets(tx, kv, session), false);
    assert.deepEqual(await listSessionTargets(tx, session.id), []);
  });
});

test("endSessionAndDeletePushTargets() keeps the session and its targets when the key-value store reports a delete failure", async () => {
  await withRollback(async (tx) => {
    const store = new FlakyStore();
    const kv = new Keyv(store);
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsessionkvfail",
      name: "Push Session KV Fail",
      email: "pushsessionkvfail@example.com",
    });
    const session = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(45) },
      { sessionId: session.id, sessionExpires: liveSessionExpires },
    );
    const sessionKey = [...store.data.keys()].find((key) =>
      key.endsWith(session.id),
    );
    assert.ok(sessionKey != null);

    // Like `@keyv/redis`, the store emits `error` and resolves `false`, the
    // same result as for a missing key.
    store.failingDeleteKeys.add(sessionKey);
    await assert.rejects(
      endSessionAndDeletePushTargets(tx, kv, session),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /key-value store reported 1 error/);
        assert.doesNotMatch(error.message, new RegExp(session.id));
        return true;
      },
    );
    assert.deepEqual(await listSessionTargets(tx, session.id), [
      { token: apnsToken(45) },
    ]);
    assert.equal((await getSession(kv, session.id))?.id, session.id);
    assert.deepEqual(kv.listeners("error"), []);

    // Once the store recovers, retrying ends the session.
    store.failingDeleteKeys.clear();
    assert.equal(await endSessionAndDeletePushTargets(tx, kv, session), true);
    assert.deepEqual(await listSessionTargets(tx, session.id), []);
    assert.equal(await getSession(kv, session.id), undefined);

    // A genuinely missing session (`false` without an error) still commits.
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(46) },
      { sessionId: session.id, sessionExpires: liveSessionExpires },
    );
    assert.equal(await endSessionAndDeletePushTargets(tx, kv, session), false);
    assert.deepEqual(await listSessionTargets(tx, session.id), []);
  });
});

test("deletePushNotificationTargetsForSession() keeps the session ID out of query errors", async () => {
  await withRollback(async (tx) => {
    const sessionId = generateUuidV7();
    // A failed statement aborts the savepoint, so the delete fails in the
    // database and Drizzle wraps it in a `DrizzleQueryError`.
    const error = await tx
      .transaction(async (savepoint) => {
        await savepoint.execute(sql`select 1 / 0`).catch(() => undefined);
        await deletePushNotificationTargetsForSession(savepoint, sessionId);
      })
      .then(
        () => assert.fail("The delete should have failed."),
        (error: unknown) => error,
      );
    assert.ok(is(error, DrizzleQueryError));
    assert.match(error.query, /"session_id"/);
    assert.ok(error.params.length > 0);
    assert.ok(error.cause != null);
    for (const text of [
      error.message,
      String(error.stack),
      JSON.stringify(error.params),
      inspect(error, { depth: 10 }),
    ]) {
      assert.doesNotMatch(text, new RegExp(sessionId));
    }
  });
});

test("registerPushNotificationTargetForSession() does not log the session ID when it rolls back", async () => {
  const records: LogRecord[] = [];
  await configure({
    reset: true,
    sinks: {
      capture: (record) => records.push(record),
      meta: () => undefined,
    },
    loggers: [
      {
        category: ["hackerspub", "models", "push"],
        lowestLevel: "debug",
        sinks: ["capture"],
      },
      {
        category: ["logtape", "meta"],
        lowestLevel: "warning",
        sinks: ["meta"],
      },
    ],
  });
  try {
    await withRollback(async (tx) => {
      const { kv } = createTestKv();
      const { account } = await insertAccountWithActor(tx, {
        username: "pushsessionlog",
        name: "Push Session Log",
        email: "pushsessionlog@example.com",
      });
      const session = await createSession(kv, {
        accountId: account.id,
        authenticationMethod: "passkey",
      });
      await deleteSession(kv, session.id);
      assert.deepEqual(
        await registerPushNotificationTargetForSession(tx, kv, session, {
          service: "apns",
          token: apnsToken(47),
        }),
        { status: "session_ended" },
      );
      const rollbackRecords = records.filter((record) =>
        record.rawMessage.toString().includes("rolled back"),
      );
      assert.equal(rollbackRecords.length, 1);
      assert.equal(rollbackRecords[0].properties.accountId, account.id);
      assert.doesNotMatch(
        inspect(rollbackRecords[0], { depth: 10 }),
        new RegExp(session.id),
      );
    });
  } finally {
    await reset();
  }
});

test("registerPushNotificationTargetForSession() rolls back when the session can no longer authenticate", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const fixture = (name: string, type?: "Organization") =>
      insertAccountWithActor(tx, {
        username: name,
        name,
        email: `${name}@example.com`,
        ...(type == null ? {} : { type }),
      });
    const rotated = await fixture("pushsessionrotated");
    const passkeyOnly = await fixture("pushsessionpasskeyonly");
    const legacy = await fixture("pushsessionlegacy");
    const banned = await fixture("pushsessionbanned");
    const suspended = await fixture("pushsessionsuspended");
    const organization = await fixture("pushsessionorg", "Organization");

    // Sessions authenticated before the account changed under the request.
    const emailSession = await createSession(kv, {
      accountId: rotated.account.id,
      authenticationMethod: "email",
      emailSessionGeneration: 0,
    });
    const legacyOnPasskeyOnly = await createSession(kv, {
      accountId: passkeyOnly.account.id,
    });
    const legacySession = await createSession(kv, {
      accountId: legacy.account.id,
    });
    const bannedSession = await createSession(kv, {
      accountId: banned.account.id,
      authenticationMethod: "passkey",
    });
    const suspendedSession = await createSession(kv, {
      accountId: suspended.account.id,
      authenticationMethod: "passkey",
    });
    const organizationSession = await createSession(kv, {
      accountId: organization.account.id,
      authenticationMethod: "passkey",
    });

    // Signing out email sessions bumps the generation.
    await tx
      .update(accountTable)
      .set({ emailSessionGeneration: 1 })
      .where(eq(accountTable.id, rotated.account.id));
    // Switching to passkey-only sign-in disables email login and bumps it.
    await tx
      .update(accountTable)
      .set({ emailLoginEnabled: false, emailSessionGeneration: 1 })
      .where(eq(accountTable.id, passkeyOnly.account.id));
    await tx
      .update(actorTable)
      .set({
        suspended: new Date("2026-01-01T00:00:00Z"),
        suspendedUntil: null,
      })
      .where(eq(actorTable.id, banned.actor.id));
    await tx
      .update(actorTable)
      .set({
        suspended: new Date("2026-01-01T00:00:00Z"),
        suspendedUntil: new Date("2999-01-01T00:00:00Z"),
      })
      .where(eq(actorTable.id, suspended.actor.id));

    const register = (
      session: { id: Uuid; accountId: Uuid; created: Date },
      seed: number,
    ) =>
      registerPushNotificationTargetForSession(tx, kv, session, {
        service: "apns",
        token: apnsToken(seed),
      });
    for (const [session, seed] of [
      [emailSession, 50],
      [legacyOnPasskeyOnly, 51],
      [bannedSession, 52],
      [organizationSession, 53],
    ] as const) {
      assert.deepEqual(await register(session, seed), {
        status: "session_ended",
      });
      assert.deepEqual(await listSessionTargets(tx, session.id), []);
    }
    // A legacy session without a generation matches generation 0, and a
    // temporary suspension does not end sessions (as in authentication).
    assert.equal((await register(legacySession, 54)).status, "registered");
    assert.equal((await register(suspendedSession, 55)).status, "registered");
  });
});

/**
 * A key-value store adapter that, like `@keyv/redis` without `throwErrors`,
 * reports a failed read or delete by emitting `error` and resolving
 * `undefined` or `false` respectively.
 */
class FlakyStore extends EventEmitter {
  readonly data = new Map<string, unknown>();
  readonly failingKeys = new Set<string>();
  readonly failingDeleteKeys = new Set<string>();
  namespace?: string;

  get(key: string): Promise<unknown> {
    if (this.failingKeys.has(key)) {
      this.emit("error", new Error(`Simulated read failure: ${key}`));
      return Promise.resolve(undefined);
    }
    return Promise.resolve(this.data.get(key));
  }

  set(key: string, value: unknown): Promise<boolean> {
    this.data.set(key, value);
    return Promise.resolve(true);
  }

  delete(key: string): Promise<boolean> {
    if (this.failingDeleteKeys.has(key)) {
      this.emit("error", new Error("Simulated delete failure."));
      return Promise.resolve(false);
    }
    return Promise.resolve(this.data.delete(key));
  }

  clear(): Promise<void> {
    this.data.clear();
    return Promise.resolve();
  }
}

test("prunePushNotificationTargetsForEndedSessions() does not treat a failed session read as an ended session", async () => {
  await withRollback(async (tx) => {
    const store = new FlakyStore();
    const kv = new Keyv(store);
    const { account } = await insertAccountWithActor(tx, {
      username: "pushsweepflaky",
      name: "Push Sweep Flaky",
      email: "pushsweepflaky@example.com",
    });
    const live = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    const missingFirst = generateUuidV7();
    const missingLater = generateUuidV7();
    // Targets are scanned in id order: missingFirst, live, missingLater.  (UUIDv7
    // values generated within one millisecond are not ordered, so sort them.)
    const ids = [generateUuidV7(), generateUuidV7(), generateUuidV7()].sort();
    await tx.insert(pushNotificationTargetTable).values(
      (
        [
          [60, missingFirst],
          [61, live.id],
          [62, missingLater],
        ] as const
      ).map(([seed, sessionId], index) => ({
        id: ids[index],
        accountId: account.id,
        service: "apns" as const,
        token: apnsToken(seed),
        sessionId,
        sessionExpires: liveSessionExpires,
        apnsEnvironment: "production" as const,
      })),
    );
    const tokens = async () =>
      (
        await tx
          .select({ token: pushNotificationTargetTable.token })
          .from(pushNotificationTargetTable)
          .where(eq(pushNotificationTargetTable.accountId, account.id))
          .orderBy(pushNotificationTargetTable.token)
      ).map((row) => row.token);

    const liveKey = [...store.data.keys()].find((key) =>
      key.endsWith(live.id),
    )!;
    assert.ok(liveKey != null);
    store.failingKeys.add(liveKey);
    // The first page reads cleanly and is pruned; the second page's read
    // fails, so it and every later page are left alone.
    await assert.rejects(
      prunePushNotificationTargetsForEndedSessions(tx, kv, { batchSize: 1 }),
      /key-value store reported 1 error/,
    );
    assert.deepEqual(await tokens(), [apnsToken(61), apnsToken(62)]);
    // In a single page, the failure keeps even the missing session's target.
    await assert.rejects(
      prunePushNotificationTargetsForEndedSessions(tx, kv),
      /key-value store reported 1 error/,
    );
    assert.deepEqual(await tokens(), [apnsToken(61), apnsToken(62)]);
    // The listener is removed after each page.
    assert.deepEqual(kv.listeners("error"), []);

    // Once reads succeed again, only the missing session's target is pruned.
    store.failingKeys.clear();
    assert.deepEqual(
      await prunePushNotificationTargetsForEndedSessions(tx, kv),
      { scanned: 2, deleted: 1 },
    );
    assert.deepEqual(await tokens(), [apnsToken(61)]);
  });
});
