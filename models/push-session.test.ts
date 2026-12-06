import assert from "node:assert";
import test from "node:test";
import { eq } from "drizzle-orm";
import {
  deletePushNotificationTargetsForSession,
  registerPushNotificationTarget,
} from "./push.ts";
import {
  prunePushNotificationTargetsForEndedSessions,
  registerPushNotificationTargetForSession,
} from "./push-session.ts";
import {
  accountTable,
  actorTable,
  pushNotificationTargetTable,
} from "./schema.ts";
import { createSession, deleteSession } from "./session.ts";
import { generateUuidV7, type Uuid } from "./uuid.ts";
import {
  createTestKv,
  insertAccountWithActor,
  withRollback,
} from "../test/postgres.ts";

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
    const session = await createSession(kv, {
      accountId: account.id,
      authenticationMethod: "passkey",
    });
    const result = await registerPushNotificationTargetForSession(
      tx,
      kv,
      session,
      { service: "apns", token: apnsToken(1), apnsEnvironment: "sandbox" },
    );
    assert.equal(result.status, "registered");
    assert.ok(result.status === "registered");
    assert.equal(result.target.sessionId, session.id);
    assert.equal(result.target.apnsEnvironment, "sandbox");
    assert.deepEqual(
      await registerPushNotificationTargetForSession(tx, kv, session, {
        service: "apns",
        token: "not-a-token",
      }),
      { status: "invalid" },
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
        { id: reassigned.id, accountId: account.id },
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
      { sessionId },
    );
    assert.equal(defaulted?.sessionId, sessionId);
    assert.equal(defaulted?.apnsEnvironment, "production");

    const sandbox = await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(2), apnsEnvironment: "sandbox" },
      { sessionId },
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
        { sessionId },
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
        { sessionId },
      ),
      undefined,
    );

    const fcm = await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "fcm", token: "fcm-token" },
      { sessionId },
    );
    assert.equal(fcm?.sessionId, null);
    assert.equal(fcm?.apnsEnvironment, null);
    const webPush = await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "web_push", subscription: webSubscription },
      { sessionId },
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

    await registerPushNotificationTarget(
      tx,
      first.account.id,
      { service: "apns", token, apnsEnvironment: "sandbox" },
      { sessionId: firstSession },
    );
    const sameAccount = await registerPushNotificationTarget(
      tx,
      first.account.id,
      { service: "apns", token },
      { sessionId: secondSession },
    );
    assert.equal(sameAccount?.accountId, first.account.id);
    assert.equal(sameAccount?.sessionId, secondSession);
    assert.equal(sameAccount?.apnsEnvironment, "production");

    const otherAccount = await registerPushNotificationTarget(
      tx,
      second.account.id,
      { service: "apns", token, apnsEnvironment: "sandbox" },
      { sessionId: thirdSession },
    );
    assert.equal(otherAccount?.accountId, second.account.id);
    assert.equal(otherAccount?.sessionId, thirdSession);
    assert.equal(otherAccount?.apnsEnvironment, "sandbox");

    const rows = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.token, token));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, thirdSession);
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
      { sessionId },
    );
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: apnsToken(7) },
      { sessionId: otherSessionId },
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
    const { kv } = createTestKv();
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
        { sessionId },
      );
    await register(owner.account.id, 10, valid.id);
    await register(owner.account.id, 11, legacyValid.id);
    await register(suspended.account.id, 12, suspendedSession.id);
    await register(owner.account.id, 20, missingSessionId);
    await register(owner.account.id, 21, foreign.id);
    await register(rotated.account.id, 22, stale.id);
    await register(banned.account.id, 23, bannedSession.id);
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
    assert.deepEqual(result, { scanned: 7, deleted: 4 });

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
