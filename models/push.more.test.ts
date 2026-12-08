import assert from "node:assert";
import test from "node:test";
import { and, eq } from "drizzle-orm";
import {
  MAX_PUSH_NOTIFICATION_TARGETS_PER_SERVICE,
  registerPushNotificationTarget,
  unregisterPushNotificationTarget,
} from "./push.ts";
import { pushNotificationTargetTable } from "./schema.ts";
import { generateUuidV7 } from "./uuid.ts";
import { insertAccountWithActor, withRollback } from "../test/postgres.ts";

/** An expiry for session-bound targets that lasts beyond the test run. */
const liveSessionExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

function webSubscription(endpoint: string) {
  return {
    endpoint,
    p256dh:
      "BAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
    auth: "AgICAgICAgICAgICAgICAg",
    expirationTime: null,
  };
}

test("registerPushNotificationTarget() rejects unsafe Web Push subscriptions", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "pushunsafe",
      name: "Push Unsafe",
      email: "pushunsafe@example.com",
    });

    for (const subscription of [
      webSubscription("http://push.example/endpoint"),
      webSubscription("https://127.0.0.1/endpoint"),
      webSubscription("https://[::ffff:127.0.0.1]/endpoint"),
      webSubscription("https://[::ffff:169.254.169.254]/endpoint"),
      webSubscription("https://[::ffff:7f00:1]/endpoint"),
      { ...webSubscription("https://push.example/endpoint"), p256dh: "@@" },
      { ...webSubscription("https://push.example/endpoint"), auth: "@@" },
      {
        ...webSubscription("https://push.example/endpoint"),
        p256dh: "dG9vLXNob3J0",
      },
      {
        ...webSubscription("https://push.example/endpoint"),
        auth: "dG9vLXNob3J0",
      },
    ]) {
      assert.equal(
        await registerPushNotificationTarget(tx, account.id, {
          service: "web_push",
          subscription,
        }),
        undefined,
      );
    }

    const stored = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.accountId, account.id));
    assert.deepEqual(stored, []);
  });
});

test("registerPushNotificationTarget() reassigns an existing Web Push endpoint", async () => {
  await withRollback(async (tx) => {
    const first = await insertAccountWithActor(tx, {
      username: "pushfirst",
      name: "Push First",
      email: "pushfirst@example.com",
    });
    const second = await insertAccountWithActor(tx, {
      username: "pushsecond",
      name: "Push Second",
      email: "pushsecond@example.com",
    });
    const endpoint = "https://push.example/endpoint/reassign";

    await registerPushNotificationTarget(tx, first.account.id, {
      service: "web_push",
      subscription: webSubscription(endpoint),
    });
    const reassigned = await registerPushNotificationTarget(
      tx,
      second.account.id,
      {
        service: "web_push",
        subscription: webSubscription(endpoint),
      },
    );

    assert.ok(reassigned != null);
    assert.equal(reassigned.accountId, second.account.id);

    const stored = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.endpoint, endpoint));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].accountId, second.account.id);
  });
});

test("registerPushNotificationTarget() evicts the oldest Web Push endpoint per account", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "pushlimit",
      name: "Push Limit",
      email: "pushlimit@example.com",
    });

    const firstEndpoint = "https://push.example/endpoint/1";
    for (let i = 0; i < MAX_PUSH_NOTIFICATION_TARGETS_PER_SERVICE; i++) {
      const endpoint = `https://push.example/endpoint/${i + 1}`;
      await registerPushNotificationTarget(tx, account.id, {
        service: "web_push",
        subscription: webSubscription(endpoint),
      });
    }

    await tx
      .update(pushNotificationTargetTable)
      .set({ updated: new Date("2000-01-01T00:00:00Z") })
      .where(eq(pushNotificationTargetTable.endpoint, firstEndpoint));

    const extraEndpoint = "https://push.example/endpoint/extra";
    await registerPushNotificationTarget(tx, account.id, {
      service: "web_push",
      subscription: webSubscription(extraEndpoint),
    });

    const endpoints = await tx
      .select({
        endpoint: pushNotificationTargetTable.endpoint,
      })
      .from(pushNotificationTargetTable)
      .where(
        and(
          eq(pushNotificationTargetTable.accountId, account.id),
          eq(pushNotificationTargetTable.service, "web_push"),
        ),
      );
    assert.equal(endpoints.length, MAX_PUSH_NOTIFICATION_TARGETS_PER_SERVICE);
    assert.ok(endpoints.some((row) => row.endpoint === extraEndpoint));
    assert.ok(!endpoints.some((row) => row.endpoint === firstEndpoint));
  });
});

test("unregisterPushNotificationTarget() only removes Web Push endpoints owned by the account", async () => {
  await withRollback(async (tx) => {
    const owner = await insertAccountWithActor(tx, {
      username: "pushowner",
      name: "Push Owner",
      email: "pushowner@example.com",
    });
    const other = await insertAccountWithActor(tx, {
      username: "pushother",
      name: "Push Other",
      email: "pushother@example.com",
    });
    const endpoint = "https://push.example/endpoint/remove";

    await registerPushNotificationTarget(tx, owner.account.id, {
      service: "web_push",
      subscription: webSubscription(endpoint),
    });

    assert.equal(
      await unregisterPushNotificationTarget(tx, other.account.id, {
        service: "web_push",
        endpoint,
      }),
      false,
    );
    assert.equal(
      await unregisterPushNotificationTarget(tx, owner.account.id, {
        service: "web_push",
        endpoint,
      }),
      true,
    );

    const stored = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.endpoint, endpoint));
    assert.deepEqual(stored, []);
  });
});

test("unregisterPushNotificationTarget() keeps an APNs token rebound by a newer session", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "pushapnsrebind",
      name: "Push APNs Rebind",
      email: "pushapnsrebind@example.com",
    });
    const olderSession = generateUuidV7();
    const newerSession = generateUuidV7();
    const rebound = "ab".repeat(32);
    const own = "cd".repeat(32);
    const legacy = "ef".repeat(32);
    const sessionOf = async (token: string) =>
      (
        await tx
          .select({ sessionId: pushNotificationTargetTable.sessionId })
          .from(pushNotificationTargetTable)
          .where(eq(pushNotificationTargetTable.token, token))
      ).map((row) => row.sessionId);

    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: rebound },
      { sessionId: olderSession, sessionExpires: liveSessionExpires },
    );
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: rebound, apnsEnvironment: "sandbox" },
      { sessionId: newerSession, sessionExpires: liveSessionExpires },
    );
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: own },
      { sessionId: olderSession, sessionExpires: liveSessionExpires },
    );
    await registerPushNotificationTarget(tx, account.id, {
      service: "apns",
      token: legacy,
    });

    // A delayed unregister from the older session must not remove the token
    // the newer session registered again.
    assert.equal(
      await unregisterPushNotificationTarget(
        tx,
        account.id,
        { service: "apns", token: rebound },
        { sessionId: olderSession },
      ),
      false,
    );
    assert.deepEqual(await sessionOf(rebound), [newerSession]);

    // The older session can still remove its own and legacy unbound targets.
    for (const token of [own, legacy]) {
      assert.equal(
        await unregisterPushNotificationTarget(
          tx,
          account.id,
          { service: "apns", token },
          { sessionId: olderSession },
        ),
        true,
      );
      assert.deepEqual(await sessionOf(token), []);
    }

    assert.equal(
      await unregisterPushNotificationTarget(
        tx,
        account.id,
        { service: "apns", token: rebound },
        { sessionId: newerSession },
      ),
      true,
    );
    assert.deepEqual(await sessionOf(rebound), []);
  });
});

test("unregisterPushNotificationTarget() ignores the session for FCM targets", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "pushfcmsession",
      name: "Push FCM Session",
      email: "pushfcmsession@example.com",
    });
    const id = generateUuidV7();
    const token = "fcm-session-token";
    // Registration clears the session ID for FCM; seed a stray one directly.
    await tx.insert(pushNotificationTargetTable).values({
      id,
      accountId: account.id,
      service: "fcm",
      token,
      sessionId: generateUuidV7(),
    });
    assert.equal(
      await unregisterPushNotificationTarget(
        tx,
        account.id,
        { service: "fcm", token },
        { sessionId: generateUuidV7() },
      ),
      true,
    );
    assert.deepEqual(
      await tx
        .select()
        .from(pushNotificationTargetTable)
        .where(eq(pushNotificationTargetTable.id, id)),
      [],
    );
  });
});
