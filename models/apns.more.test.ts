import assert from "node:assert";
import { Buffer } from "node:buffer";
import { generateKeyPairSync } from "node:crypto";
import process from "node:process";
import test, { type TestContext } from "node:test";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { ApnsClient, ApnsError, Errors, Host, type Notification } from "apns2";
import { and, eq } from "drizzle-orm";
import {
  MAX_APNS_DEVICE_TOKENS_PER_ACCOUNT,
  registerApnsDeviceToken,
  resetApnsStateForTesting,
  sendApnsNotification,
  unregisterApnsDeviceToken,
} from "./apns.ts";
import { encodeNodeId } from "./node-id.ts";
import { registerPushNotificationTarget } from "./push.ts";
import {
  accountTable,
  actorTable,
  notificationTable,
  postTable,
  pushNotificationTargetTable,
} from "./schema.ts";
import { generateUuidV7 } from "./uuid.ts";
import {
  insertAccountWithActor,
  insertNotePost,
  insertRemoteActor,
  withRollback,
} from "../test/postgres.ts";

function tokenWithSuffix(suffix: string): string {
  return `${"0".repeat(64 - suffix.length)}${suffix}`;
}

function configureApns(t: TestContext, host?: string): void {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const saved = Object.entries({
    APNS_TEAM_ID: "TESTTEAMID",
    APNS_KEY_ID: "TESTKEYID",
    APNS_SIGNING_KEY: privateKey,
    APNS_DEFAULT_TOPIC: "pub.hackers.test",
    APNS_HOST: host,
  }).map(([key, value]) => {
    const previous = process.env[key];
    if (value == null) delete process.env[key];
    else process.env[key] = value;
    return [key, previous] as const;
  });
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    await resetApnsStateForTesting();
  });
}

function apnsError(
  notification: Notification,
  reason: string,
): { error: ApnsError } {
  return {
    error: new ApnsError({
      statusCode: 400,
      notification,
      response: { reason, timestamp: 0 },
    }),
  };
}

test("sendApnsNotification sends localized wire payloads with an unread badge and routes by environment", async (t) => {
  configureApns(t, "apns.example.com");
  interface WireRequest {
    path: string;
    headers: Record<string, string>;
    body: string;
  }
  const wire: WireRequest[] = [];
  const batches: { client: ApnsClient; tokens: string[] }[] = [];
  const sendMany = ApnsClient.prototype.sendMany;
  t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    function (this: ApnsClient, notifications: Notification[]) {
      if (!batches.some(({ client }) => client === this)) {
        t.mock.method(this.client, "request", (request: WireRequest) => {
          wire.push(request);
          return Promise.resolve({ statusCode: 200 });
        });
      }
      batches.push({
        client: this,
        tokens: notifications.map(({ deviceToken }) => deviceToken),
      });
      return sendMany.call(this, notifications);
    },
  );

  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "apnspayload",
      name: "Recipient",
      email: "apnspayload@example.com",
    });
    const actor = await insertRemoteActor(tx, {
      username: "apnssender",
      name: "보낸 사람",
      host: "remote.example",
    });
    const { post } = await insertNotePost(tx, {
      account,
      actorId: actor.id,
      contentHtml: "<p>미리 보기</p>",
      visibility: "public",
    });
    const notificationId = generateUuidV7();
    const options = {
      accountId: account.id,
      notificationId,
      actorId: actor.id,
      postId: post.id,
      type: "reply",
    } as const;
    await tx.insert(notificationTable).values({
      id: notificationId,
      accountId: account.id,
      actorIds: [actor.id],
      postId: post.id,
      type: "reply",
    });
    await tx
      .update(accountTable)
      .set({ locales: ["ko-KR"], pushNotificationPreviewPolicy: "public_only" })
      .where(eq(accountTable.id, account.id));
    const legacy = tokenWithSuffix("111");
    const production = tokenWithSuffix("222");
    const sandbox = tokenWithSuffix("333");
    await registerApnsDeviceToken(tx, account.id, legacy);
    for (const [token, apnsEnvironment] of [
      [production, "production"],
      [sandbox, "sandbox"],
    ] as const) {
      await registerPushNotificationTarget(tx, account.id, {
        service: "apns",
        token,
        apnsEnvironment,
      });
    }

    const ttlSeconds = 24 * 60 * 60;
    const before = Math.round(Date.now() / 1000) + ttlSeconds;
    await sendApnsNotification(tx, options);
    const after = Math.round(Date.now() / 1000) + ttlSeconds;
    assert.deepStrictEqual(
      new Map(
        batches.map(({ client, tokens }) => [client.host, new Set(tokens)]),
      ),
      new Map([
        ["apns.example.com", new Set([legacy, production])],
        [Host.development, new Set([sandbox])],
      ]),
    );
    assert.equal(batches.length, 2);
    assert.equal(wire.length, 3);
    assert.deepStrictEqual(
      new Set(wire.map(({ path }) => path)),
      new Set(
        [legacy, production, sandbox].map((token) => `/3/device/${token}`),
      ),
    );
    const title = "새 댓글";
    const body = "보낸 사람 님이 회원님의 콘텐츠에 댓글을 달았습니다";
    const expected = {
      aps: {
        alert: { title, body: `${body}\n미리 보기` },
        "thread-id": post.id,
        badge: 1,
        sound: "default",
      },
      v: 1,
      notificationId,
      type: "reply",
      accountNodeId: encodeNodeId("Account", account.id),
      actorId: actor.id,
      actorHandle: actor.handle,
      postId: post.id,
      postNodeId: encodeNodeId("Note", post.id),
      emoji: null,
    };
    for (const request of wire) {
      const expiration = Number(request.headers["apns-expiration"]);
      assert.ok(expiration >= before && expiration <= after);
      assert.equal(request.headers["apns-topic"], "pub.hackers.test");
      assert.equal(request.headers["apns-push-type"], "alert");
      // apns2 omits the header for immediate priority, the APNs default of 10.
      assert.equal(request.headers["apns-priority"] ?? "10", "10");
      assert.equal(request.headers["apns-collapse-id"], notificationId);
      assert.deepStrictEqual(JSON.parse(request.body), expected);
    }

    await tx
      .update(accountTable)
      .set({ pushNotificationPreviewPolicy: "none" })
      .where(eq(accountTable.id, account.id));
    await sendApnsNotification(tx, options);
    assert.equal(JSON.parse(wire.at(-1)!.body).aps.alert.body, body);
    await tx
      .update(postTable)
      .set({ visibility: "followers" })
      .where(eq(postTable.id, post.id));
    await tx
      .update(accountTable)
      .set({ pushNotificationPreviewPolicy: "public_only" })
      .where(eq(accountTable.id, account.id));
    await sendApnsNotification(tx, options);
    assert.equal(JSON.parse(wire.at(-1)!.body).aps.alert.body, body);

    await tx
      .update(accountTable)
      .set({ pushNotificationPreviewPolicy: "all" })
      .where(eq(accountTable.id, account.id));
    await sendApnsNotification(tx, options);
    assert.equal(
      JSON.parse(wire.at(-1)!.body).aps.alert.body,
      expected.aps.alert.body,
    );

    const largeName = "😀".repeat(80);
    const largePreview = "🦣".repeat(140);
    await tx
      .update(actorTable)
      .set({ name: largeName })
      .where(eq(actorTable.id, actor.id));
    await tx
      .update(postTable)
      .set({ contentHtml: `<p>${largePreview}</p>` })
      .where(eq(postTable.id, post.id));
    await sendApnsNotification(tx, options);
    const large = wire.at(-1)!.body;
    assert.equal(
      JSON.parse(large).aps.alert.body,
      `${largeName} 님이 회원님의 콘텐츠에 댓글을 달았습니다\n${largePreview}`,
    );
    assert.ok(Buffer.byteLength(large, "utf8") < 4096);

    await sendApnsNotification(tx, {
      accountId: account.id,
      notificationId,
      actorId: null,
      type: "invitation_granted",
    });
    assert.deepStrictEqual(JSON.parse(wire.at(-1)!.body), {
      aps: {
        alert: {
          title: "초대장이 지급됨",
          body: "Hackers' Pub 님이 회원님에게 초대장을 지급했습니다",
        },
        "thread-id": "invitation_granted",
        badge: 1,
        sound: "default",
      },
      v: 1,
      notificationId,
      type: "invitation_granted",
      accountNodeId: expected.accountNodeId,
      emoji: null,
    });
    assert.equal(new Set(batches.map(({ client }) => client)).size, 2);
  });
});

test("sendApnsNotification avoids payload and badge queries without APNs targets", async (t) => {
  configureApns(t);
  const send = t.mock.method(ApnsClient.prototype, "sendMany", async () => []);
  await withRollback(async (tx) => {
    const select = t.mock.method(tx, "select");
    const count = t.mock.method(tx, "$count");
    await sendApnsNotification(tx, {
      accountId: generateUuidV7(),
      notificationId: generateUuidV7(),
      type: "follow",
      actorId: generateUuidV7(),
    });
    assert.equal(select.mock.callCount(), 1);
    assert.equal(count.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
  });
});

test("sendApnsNotification only removes stale tokens and logs configuration failures once per reason", async (t) => {
  configureApns(t);
  const logs: LogRecord[] = [];
  await configure({
    sinks: {
      capture: (record) => {
        logs.push(record);
      },
      meta: () => {},
    },
    loggers: [
      { category: ["hackerspub", "models", "apns"], sinks: ["capture"] },
      { category: ["logtape", "meta"], sinks: ["meta"] },
    ],
  });
  t.after(reset);
  const stale = [
    Errors.badDeviceToken,
    Errors.deviceTokenNotForTopic,
    Errors.unregistered,
  ];
  const configuration = [
    Errors.invalidProviderToken,
    Errors.topicDisallowed,
    Errors.badTopic,
    Errors.missingTopic,
    Errors.badCertificateEnvironment,
    Errors.expiredProviderToken,
  ];
  const transient = [
    Errors.tooManyRequests,
    Errors.serviceUnavailable,
    Errors.internalServerError,
    Errors.shutdown,
    Errors.idleTimeout,
  ];
  const failures = new Map(
    [...stale, ...configuration, ...transient].map((reason, i) => [
      tokenWithSuffix((i + 1).toString(16)),
      reason,
    ]),
  );
  const send = t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    function (this: ApnsClient, notifications: Notification[]) {
      return Promise.resolve(
        notifications.map((notification) =>
          apnsError(notification, failures.get(notification.deviceToken)!),
        ),
      );
    },
  );
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "apnsfailures",
      name: "APNS Failures",
      email: "apnsfailures@example.com",
    });
    await tx.insert(pushNotificationTargetTable).values(
      [...failures.keys()].map((token) => ({
        id: generateUuidV7(),
        accountId: account.id,
        service: "apns" as const,
        token,
      })),
    );
    const options = {
      accountId: account.id,
      notificationId: generateUuidV7(),
      type: "follow",
      actorId: null,
    } as const;
    await sendApnsNotification(tx, options);
    await sendApnsNotification(tx, options);
    assert.equal(send.mock.callCount(), 2);
    const client = send.mock.calls[0].this;
    assert.ok(client instanceof ApnsClient);
    assert.equal(client.host, Host.production);
    const remaining = await tx
      .select({ token: pushNotificationTargetTable.token })
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.accountId, account.id));
    assert.deepStrictEqual(
      new Set(remaining.map(({ token }) => token)),
      new Set([...failures.keys()].slice(stale.length)),
    );
    assert.deepStrictEqual(
      logs
        .filter(({ level }) => level === "error")
        .map(({ properties }) => properties.reason)
        .sort(),
      [...configuration].sort(),
    );
    assert.equal(
      logs.filter(({ level }) => level === "warning").length,
      stale.length + transient.length * 2,
    );
    assert.ok(
      [...failures.keys()].every(
        (token) => !JSON.stringify(logs).includes(token),
      ),
    );
  });
});

test(
  "sendApnsNotification stops waiting after five seconds without pruning the timed-out batch",
  { timeout: 10_000 },
  async (t) => {
    configureApns(t);
    const started = Promise.withResolvers<void>();
    const stalled =
      Promise.withResolvers<
        ReturnType<ApnsClient["sendMany"]> extends Promise<infer Results>
          ? Results
          : never
      >();
    let notification: Notification | undefined;
    t.mock.method(
      ApnsClient.prototype,
      "sendMany",
      (notifications: Notification[]) => {
        notification = notifications[0];
        t.mock.timers.enable({ apis: ["setTimeout"] });
        started.resolve();
        return stalled.promise;
      },
    );
    await withRollback(async (tx) => {
      const { account } = await insertAccountWithActor(tx, {
        username: "apnstimeout",
        name: "APNS Timeout",
        email: "apnstimeout@example.com",
      });
      const token = tokenWithSuffix("999");
      await registerApnsDeviceToken(tx, account.id, token);
      const send = sendApnsNotification(tx, {
        accountId: account.id,
        notificationId: generateUuidV7(),
        type: "follow",
        actorId: null,
      });
      await started.promise;
      t.mock.timers.tick(5000);
      await send;
      t.mock.timers.reset();
      assert.ok(notification != null);
      stalled.resolve([apnsError(notification, Errors.unregistered)]);
      const stored = await tx
        .select()
        .from(pushNotificationTargetTable)
        .where(eq(pushNotificationTargetTable.token, token));
      assert.equal(stored.length, 1);
    });
  },
);

test("registerApnsDeviceToken() reassigns an existing token to the new account", async () => {
  await withRollback(async (tx) => {
    const first = await insertAccountWithActor(tx, {
      username: "apnsfirst",
      name: "APNS First",
      email: "apnsfirst@example.com",
    });
    const second = await insertAccountWithActor(tx, {
      username: "apnssecond",
      name: "APNS Second",
      email: "apnssecond@example.com",
    });
    const token = tokenWithSuffix("1");

    await registerApnsDeviceToken(tx, first.account.id, token);
    const reassigned = await registerApnsDeviceToken(
      tx,
      second.account.id,
      token,
    );

    assert.ok(reassigned != null);
    assert.equal(reassigned.accountId, second.account.id);

    const stored = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.token, token));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].accountId, second.account.id);
  });
});

test("registerApnsDeviceToken() evicts the oldest token when over the per-account limit", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "apnslimit",
      name: "APNS Limit",
      email: "apnslimit@example.com",
    });

    for (let i = 0; i < MAX_APNS_DEVICE_TOKENS_PER_ACCOUNT; i++) {
      const suffix = (i + 1).toString(16).padStart(2, "0");
      await registerApnsDeviceToken(
        tx,
        account.account.id,
        tokenWithSuffix(suffix),
      );
    }

    const extraToken = tokenWithSuffix("ff");
    await registerApnsDeviceToken(tx, account.account.id, extraToken);

    const tokens = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(
        and(
          eq(pushNotificationTargetTable.accountId, account.account.id),
          eq(pushNotificationTargetTable.service, "apns"),
        ),
      )
      .orderBy(
        pushNotificationTargetTable.created,
        pushNotificationTargetTable.id,
      );
    assert.equal(tokens.length, MAX_APNS_DEVICE_TOKENS_PER_ACCOUNT);
    assert.ok(tokens.some((row) => row.token === extraToken));
    assert.ok(!tokens.some((row) => row.token === tokenWithSuffix("01")));
  });
});

test("unregisterApnsDeviceToken() only removes tokens owned by the account", async () => {
  await withRollback(async (tx) => {
    const owner = await insertAccountWithActor(tx, {
      username: "apnsowner",
      name: "APNS Owner",
      email: "apnsowner@example.com",
    });
    const other = await insertAccountWithActor(tx, {
      username: "apnsother",
      name: "APNS Other",
      email: "apnsother@example.com",
    });
    const token = tokenWithSuffix("ab");

    await registerApnsDeviceToken(tx, owner.account.id, token);

    assert.equal(
      await unregisterApnsDeviceToken(tx, other.account.id, token),
      false,
    );
    assert.equal(
      await unregisterApnsDeviceToken(tx, owner.account.id, token),
      true,
    );

    const stored = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.token, token));
    assert.deepEqual(stored, []);
  });
});
