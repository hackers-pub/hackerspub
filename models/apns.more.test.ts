import assert from "node:assert";
import { Buffer } from "node:buffer";
import { generateKeyPairSync } from "node:crypto";
import process from "node:process";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  ApnsClient,
  ApnsError,
  Errors,
  Host,
  Notification,
  type NotificationOptions,
} from "apns2";
import { and, eq, sql } from "drizzle-orm";
import {
  buildApnsNotificationOptions,
  MAX_APNS_DEVICE_TOKENS_PER_ACCOUNT,
  registerApnsDeviceToken,
  resetApnsStateForTesting,
  sendApnsNotification,
  unregisterApnsDeviceToken,
} from "./apns.ts";
import { encodeNodeId } from "./node-id.ts";
import {
  deletePushNotificationTargetsForSession,
  registerPushNotificationTarget,
} from "./push.ts";
import {
  accountTable,
  actorTable,
  type CustomEmoji,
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

/** An expiry for session-bound targets that lasts beyond the test run. */
const liveSessionExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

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
    await registerApnsDeviceToken(tx, account.id, legacy, {
      sessionId: generateUuidV7(),
      sessionExpires: liveSessionExpires,
    });
    for (const [token, apnsEnvironment] of [
      [production, "production"],
      [sandbox, "sandbox"],
    ] as const) {
      await registerPushNotificationTarget(
        tx,
        account.id,
        { service: "apns", token, apnsEnvironment },
        { sessionId: generateUuidV7(), sessionExpires: liveSessionExpires },
      );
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
    const assertNewGenericRequests = (start: number): void => {
      const requests = wire.slice(start);
      assert.deepStrictEqual(
        requests.map(({ path }) => path).sort(),
        [legacy, production, sandbox]
          .map((token) => `/3/device/${token}`)
          .sort(),
      );
      for (const request of requests) {
        assert.equal(JSON.parse(request.body).aps.alert.body, body);
      }
    };
    let sent = wire.length;
    await sendApnsNotification(tx, options);
    assertNewGenericRequests(sent);
    await tx
      .update(postTable)
      .set({ visibility: "followers" })
      .where(eq(postTable.id, post.id));
    await tx
      .update(accountTable)
      .set({ pushNotificationPreviewPolicy: "public_only" })
      .where(eq(accountTable.id, account.id));
    sent = wire.length;
    await sendApnsNotification(tx, options);
    assertNewGenericRequests(sent);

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
  const stale = [Errors.badDeviceToken, Errors.unregistered];
  // A wrong APNS_DEFAULT_TOPIC reports DeviceTokenNotForTopic for every
  // token, so it must never delete targets.
  const configuration = [
    Errors.deviceTokenNotForTopic,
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
        sessionId: generateUuidV7(),
        sessionExpires: liveSessionExpires,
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

test("sendApnsNotification ignores a sandbox APNS_HOST for production tokens", async (t) => {
  // Spellings an operator may have kept from the old .env.sample.
  const sandboxHosts = [
    "sandbox",
    "Development",
    Host.development,
    "API.Sandbox.Push.Apple.com.",
    "api.sandbox.push.apple.com:443",
    "api.development.push.apple.com",
  ];
  configureApns(t, sandboxHosts[0]);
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
  const production = tokenWithSuffix("aaa");
  const sandbox = tokenWithSuffix("bbb");
  const batches: { host: string; tokens: string[] }[] = [];
  t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    function (this: ApnsClient, notifications: Notification[]) {
      batches.push({
        host: this.host,
        tokens: notifications.map(({ deviceToken }) => deviceToken),
      });
      // Like Apple, the sandbox host rejects production tokens.
      return Promise.resolve(
        notifications.map((notification) =>
          this.host === Host.development &&
          notification.deviceToken === production
            ? apnsError(notification, Errors.badDeviceToken)
            : notification,
        ),
      );
    },
  );
  for (const host of sandboxHosts) {
    process.env.APNS_HOST = host;
    await resetApnsStateForTesting();
    batches.length = 0;
    logs.length = 0;
    await withRollback(async (tx) => {
      const { account } = await insertAccountWithActor(tx, {
        username: "apnssandboxhost",
        name: "APNS Sandbox Host",
        email: "apnssandboxhost@example.com",
      });
      for (const [token, apnsEnvironment] of [
        [production, "production"],
        [sandbox, "sandbox"],
      ] as const) {
        await registerPushNotificationTarget(
          tx,
          account.id,
          { service: "apns", token, apnsEnvironment },
          { sessionId: generateUuidV7(), sessionExpires: liveSessionExpires },
        );
      }
      const options = {
        accountId: account.id,
        notificationId: generateUuidV7(),
        type: "follow",
        actorId: null,
      } as const;
      await sendApnsNotification(tx, options);
      await sendApnsNotification(tx, options);
      assert.deepStrictEqual(
        batches.map((batch) => JSON.stringify(batch)).sort(),
        [1, 2]
          .flatMap(() => [
            { host: Host.production, tokens: [production] },
            { host: Host.development, tokens: [sandbox] },
          ])
          .map((batch) => JSON.stringify(batch))
          .sort(),
        host,
      );
      const remaining = await tx
        .select({ token: pushNotificationTargetTable.token })
        .from(pushNotificationTargetTable)
        .where(eq(pushNotificationTargetTable.accountId, account.id));
      assert.deepStrictEqual(
        new Set(remaining.map(({ token }) => token)),
        new Set([production, sandbox]),
        host,
      );
      const warnings = logs.filter(
        ({ level, properties }) =>
          level === "warning" && properties.configuredHost === host,
      );
      assert.equal(warnings.length, 1, host);
      assert.equal(warnings[0].properties.host, Host.production);
    });
  }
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
      await registerApnsDeviceToken(tx, account.id, token, {
        sessionId: generateUuidV7(),
        sessionExpires: liveSessionExpires,
      });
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
      // Let any handler for the late result run and its delete reach Postgres.
      await setImmediate();
      await tx.execute(sql`select 1`);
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
    const sessionId = generateUuidV7();

    await registerApnsDeviceToken(tx, owner.account.id, token, {
      sessionId,
      sessionExpires: liveSessionExpires,
    });

    assert.equal(
      await unregisterApnsDeviceToken(tx, other.account.id, token, sessionId),
      false,
    );
    assert.equal(
      await unregisterApnsDeviceToken(
        tx,
        owner.account.id,
        token,
        generateUuidV7(),
      ),
      false,
    );
    assert.equal(
      await unregisterApnsDeviceToken(tx, owner.account.id, token, sessionId),
      true,
    );

    const stored = await tx
      .select()
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.token, token));
    assert.deepEqual(stored, []);
  });
});

test("sendApnsNotification skips APNs targets that are not bound to a session", async (t) => {
  configureApns(t);
  const sent: string[] = [];
  const send = t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    (notifications: Notification[]) => {
      sent.push(...notifications.map(({ deviceToken }) => deviceToken));
      return Promise.resolve([]);
    },
  );
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "apnsunbound",
      name: "APNS Unbound",
      email: "apnsunbound@example.com",
    });
    const unbound = tokenWithSuffix("a1");
    const bound = tokenWithSuffix("a2");
    await registerApnsDeviceToken(tx, account.id, unbound);
    const options = {
      accountId: account.id,
      notificationId: generateUuidV7(),
      type: "follow",
      actorId: null,
    } as const;
    await sendApnsNotification(tx, options);
    assert.equal(send.mock.callCount(), 0);

    await registerApnsDeviceToken(tx, account.id, bound, {
      sessionId: generateUuidV7(),
      sessionExpires: liveSessionExpires,
    });
    await sendApnsNotification(tx, options);
    assert.deepStrictEqual(sent, [bound]);
  });
});

test("sendApnsNotification skips targets whose session has expired", async (t) => {
  configureApns(t);
  const sent: string[] = [];
  t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    (notifications: Notification[]) => {
      sent.push(...notifications.map(({ deviceToken }) => deviceToken));
      return Promise.resolve([]);
    },
  );
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "apnsexpired",
      name: "APNS Expired",
      email: "apnsexpired@example.com",
    });
    const expired = tokenWithSuffix("b1");
    const live = tokenWithSuffix("b2");
    // The key-value store dropped the first session silently; nothing ended
    // it explicitly, so its target is still registered.
    await registerApnsDeviceToken(tx, account.id, expired, {
      sessionId: generateUuidV7(),
      sessionExpires: new Date(Date.now() - 60_000),
    });
    await registerApnsDeviceToken(tx, account.id, live, {
      sessionId: generateUuidV7(),
      sessionExpires: new Date(Date.now() + 60 * 60_000),
    });
    const options = {
      accountId: account.id,
      notificationId: generateUuidV7(),
      type: "follow",
      actorId: null,
    } as const;
    await sendApnsNotification(tx, options);
    assert.deepStrictEqual(sent, [live]);

    // Once every session has expired, nothing is sent.
    await tx
      .update(pushNotificationTargetTable)
      .set({ sessionExpires: new Date(Date.now() - 1000) })
      .where(eq(pushNotificationTargetTable.token, live));
    sent.length = 0;
    await sendApnsNotification(tx, options);
    assert.deepStrictEqual(sent, []);

    // Skipped targets are left for the prune sweep rather than deleted here.
    const rows = await tx
      .select({ token: pushNotificationTargetTable.token })
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.accountId, account.id));
    assert.deepStrictEqual(
      rows.map((row) => row.token).sort(),
      [expired, live].sort(),
    );
  });
});

test("sendApnsNotification only prunes stale tokens still registered for the failing environment", async (t) => {
  configureApns(t);
  let duringSend: (() => Promise<void>) | undefined;
  t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    async (notifications: Notification[]) => {
      await duringSend?.();
      return notifications.map((notification) =>
        apnsError(notification, Errors.badDeviceToken),
      );
    },
  );
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "apnsenvstale",
      name: "APNS Env Stale",
      email: "apnsenvstale@example.com",
    });
    const options = {
      accountId: account.id,
      notificationId: generateUuidV7(),
      type: "follow",
      actorId: null,
    } as const;
    const corrected = tokenWithSuffix("b1");
    const sessionId = generateUuidV7();
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: corrected, apnsEnvironment: "production" },
      { sessionId, sessionExpires: liveSessionExpires },
    );
    // The client corrects the registration to the sandbox environment while
    // the production send that will fail with BadDeviceToken is in flight.
    duringSend = async () => {
      duringSend = undefined;
      await registerPushNotificationTarget(
        tx,
        account.id,
        { service: "apns", token: corrected, apnsEnvironment: "sandbox" },
        { sessionId, sessionExpires: liveSessionExpires },
      );
    };
    await sendApnsNotification(tx, options);
    const kept = await tx
      .select({ apnsEnvironment: pushNotificationTargetTable.apnsEnvironment })
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.token, corrected));
    assert.deepStrictEqual(kept, [{ apnsEnvironment: "sandbox" }]);

    // Matching environments (including rows without one, which are sent as
    // production) are pruned.
    await tx.insert(pushNotificationTargetTable).values({
      id: generateUuidV7(),
      accountId: account.id,
      service: "apns",
      token: tokenWithSuffix("b2"),
      sessionId,
      sessionExpires: liveSessionExpires,
      apnsEnvironment: null,
    });
    await registerPushNotificationTarget(
      tx,
      account.id,
      { service: "apns", token: tokenWithSuffix("b3") },
      { sessionId, sessionExpires: liveSessionExpires },
    );
    await sendApnsNotification(tx, options);
    const remaining = await tx
      .select({ token: pushNotificationTargetTable.token })
      .from(pushNotificationTargetTable)
      .where(eq(pushNotificationTargetTable.accountId, account.id));
    assert.deepStrictEqual(remaining, []);
  });
});

function apnsPayloadBytes(options: NotificationOptions): number {
  return Buffer.byteLength(
    JSON.stringify(new Notification("token", options).buildApnsOptions()),
    "utf8",
  );
}

function assertRequiredApnsKeys(
  options: NotificationOptions,
  expected: Record<string, unknown>,
): Record<string, unknown> {
  const payload = new Notification("token", options).buildApnsOptions();
  assert.ok(apnsPayloadBytes(options) <= 4096);
  for (const [key, value] of Object.entries(expected)) {
    assert.deepStrictEqual(payload[key], value, key);
  }
  return payload;
}

test("buildApnsNotificationOptions keeps payloads within the APNs size limit", () => {
  const notificationId = generateUuidV7();
  const actorId = generateUuidV7();
  const postId = generateUuidV7();
  const required = {
    v: 1,
    notificationId,
    type: "react",
    accountNodeId: encodeNodeId("Account", generateUuidV7()),
  } as const;
  const data = {
    notificationId,
    type: "react",
    accountNodeId: required.accountNodeId,
    actorId,
    postId,
    postNodeId: encodeNodeId("Note", postId),
  } as const;
  const options = { notificationId, type: "react", postId } as const;
  const longHandle = `@${"h".repeat(300)}@remote.example`;
  const longEmoji = `:${"e".repeat(300)}:`;

  // An oversized handle is omitted; a handle at the limit is kept.
  const boundaryHandle = "a".repeat(256);
  const handled = assertRequiredApnsKeys(
    buildApnsNotificationOptions(
      { title: "t", body: "b", data: { ...data, actorHandle: longHandle } },
      1,
      { ...options, emoji: "👍" },
    )!,
    { ...required, actorId, postId, emoji: "👍" },
  );
  assert.ok(!("actorHandle" in handled));
  assertRequiredApnsKeys(
    buildApnsNotificationOptions(
      { title: "t", body: "b", data: { ...data, actorHandle: boundaryHandle } },
      1,
      options,
    )!,
    { actorHandle: boundaryHandle },
  );

  // Oversized emoji names, plain or custom, become null.
  for (const emoji of [
    longEmoji,
    { name: longEmoji } as Pick<CustomEmoji, "name"> as CustomEmoji,
  ]) {
    assertRequiredApnsKeys(
      buildApnsNotificationOptions({ title: "t", body: "b", data }, 1, {
        ...options,
        emoji,
      })!,
      { ...required, emoji: null, actorId, postNodeId: data.postNodeId },
    );
  }

  // A long preview is dropped before anything else.
  const generic = "g".repeat(2000);
  const previewed = assertRequiredApnsKeys(
    buildApnsNotificationOptions(
      {
        title: "t",
        body: `${generic}\n${"p".repeat(3000)}`,
        data: { ...data, actorHandle: "@actor@remote.example" },
      },
      1,
      options,
    )!,
    { ...required, actorHandle: "@actor@remote.example", actorId },
  );
  assert.equal(
    (previewed.aps as { alert: { body: string } }).alert.body,
    generic,
  );

  // Everything oversized: routing keys are dropped and the body truncated.
  for (const genericBody of [
    "a".repeat(5000), // Single-byte characters fill the budget exactly.
    "😀".repeat(3000),
    '"'.repeat(5000),
    "\u0001".repeat(5000),
  ]) {
    const everything = assertRequiredApnsKeys(
      buildApnsNotificationOptions(
        {
          title: "t",
          body: `${genericBody}\n${"🦣".repeat(3000)}`,
          data: { ...data, actorHandle: longHandle },
        },
        1,
        { ...options, emoji: longEmoji },
      )!,
      { ...required, postId, emoji: null },
    );
    for (const key of ["actorHandle", "postNodeId", "actorId"]) {
      assert.ok(!(key in everything), key);
    }
    const body = (everything.aps as { alert: { body: string } }).alert.body;
    assert.ok(body.endsWith("..."));
    assert.ok(body.length > 3);
  }
});

test("sendApnsNotification re-selects targets after building the payload", async (t) => {
  configureApns(t);
  const sent: string[] = [];
  t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    (notifications: Notification[]) => {
      sent.push(...notifications.map(({ deviceToken }) => deviceToken));
      return Promise.resolve([]);
    },
  );
  await withRollback(async (tx) => {
    const a = await insertAccountWithActor(tx, {
      username: "apnsreselecta",
      name: "APNS Reselect A",
      email: "apnsreselecta@example.com",
    });
    const b = await insertAccountWithActor(tx, {
      username: "apnsreselectb",
      name: "APNS Reselect B",
      email: "apnsreselectb@example.com",
    });
    const moved = tokenWithSuffix("c1");
    const kept = tokenWithSuffix("c2");
    const revokedSession = generateUuidV7();
    await registerApnsDeviceToken(tx, a.account.id, moved, {
      sessionId: revokedSession,
      sessionExpires: liveSessionExpires,
    });
    await registerApnsDeviceToken(tx, a.account.id, kept, {
      sessionId: generateUuidV7(),
      sessionExpires: liveSessionExpires,
    });
    // The unread badge query runs while the payload is being built: revoke
    // A's session there and let B register the same device token.
    const count = tx.$count.bind(tx);
    t.mock.method(tx, "$count", (...args: Parameters<typeof count>) => {
      // Nested counts are synchronous subquery builders; pause only the
      // outer unread-notification count.
      if (args[0] !== notificationTable) return count(...args);
      return (async () => {
        await deletePushNotificationTargetsForSession(tx, revokedSession);
        await registerApnsDeviceToken(tx, b.account.id, moved, {
          sessionId: generateUuidV7(),
          sessionExpires: liveSessionExpires,
        });
        return await count(...args);
      })();
    });
    await sendApnsNotification(tx, {
      accountId: a.account.id,
      notificationId: generateUuidV7(),
      type: "follow",
      actorId: null,
    });
    assert.deepStrictEqual(sent, [kept]);
  });
});

test("sendApnsNotification keeps a stale token re-registered by another session during the send", async (t) => {
  configureApns(t);
  let duringSend: (() => Promise<void>) | undefined;
  t.mock.method(
    ApnsClient.prototype,
    "sendMany",
    async (notifications: Notification[]) => {
      await duringSend?.();
      return notifications.map((notification) =>
        apnsError(notification, Errors.unregistered),
      );
    },
  );
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "apnssessionstale",
      name: "APNS Session Stale",
      email: "apnssessionstale@example.com",
    });
    const options = {
      accountId: account.id,
      notificationId: generateUuidV7(),
      type: "follow",
      actorId: null,
    } as const;
    const token = tokenWithSuffix("d1");
    const newerSession = generateUuidV7();
    await registerApnsDeviceToken(tx, account.id, token, {
      sessionId: generateUuidV7(),
      sessionExpires: liveSessionExpires,
    });
    // Same environment, but the token is registered again by a newer session
    // while the send to the older registration is in flight.
    duringSend = async () => {
      duringSend = undefined;
      await registerApnsDeviceToken(tx, account.id, token, {
        sessionId: newerSession,
        sessionExpires: liveSessionExpires,
      });
    };
    await sendApnsNotification(tx, options);
    const select = () =>
      tx
        .select({ sessionId: pushNotificationTargetTable.sessionId })
        .from(pushNotificationTargetTable)
        .where(eq(pushNotificationTargetTable.token, token));
    assert.deepStrictEqual(await select(), [{ sessionId: newerSession }]);

    // The registration that was actually sent to is still pruned.
    await sendApnsNotification(tx, options);
    assert.deepStrictEqual(await select(), []);
  });
});
