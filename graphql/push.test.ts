import assert from "node:assert";
import process from "node:process";
import test from "node:test";
import {
  deletePushNotificationTargetsForSession,
  registerPushNotificationTarget,
} from "@hackerspub/models/push";
import {
  actorTable,
  pushNotificationTargetTable,
} from "@hackerspub/models/schema";
import { createSession, deleteSession } from "@hackerspub/models/session";
import { generateUuidV7, type Uuid } from "@hackerspub/models/uuid";
import { clearWebPushEnvConfigCacheForTesting } from "@hackerspub/models/webpush";
import { eq } from "drizzle-orm";
import { execute, parse } from "graphql";
import type { ServerContext } from "./builder.ts";
import { createYogaServer, schema } from "./mod.ts";
import {
  createTestKv,
  insertAccountWithActor,
  makeGuestContext,
  makeUserContext,
  toPlainJson,
  withRollback,
} from "../test/postgres.ts";

const validApnsToken = "0123456789abcdef".repeat(4);
const validWebPushP256dh =
  "BAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
const validWebPushAuth = "AgICAgICAgICAgICAgICAg";

/**
 * A user context whose session is stored in the key-value store, as APNs
 * registration checks that the session still exists after the write.
 */
async function makeLiveSessionContext(
  tx: Parameters<typeof makeUserContext>[0],
  account: Parameters<typeof makeUserContext>[1],
) {
  const { kv } = createTestKv();
  const session = await createSession(kv, {
    accountId: account.id,
    authenticationMethod: "passkey",
  });
  return makeUserContext(tx, account, { kv, session });
}

const vapidKeyQuery = parse(`
  query WebPushVapidPublicKey {
    webPushVapidPublicKey
  }
`);

const registerMutation = parse(`
  mutation RegisterPushNotificationTarget(
    $input: RegisterPushNotificationTargetInput!
  ) {
    registerPushNotificationTarget(input: $input) {
      __typename
      ... on RegisterPushNotificationTargetPayload {
        service
        token
        endpoint
      }
      ... on InvalidInputError {
        inputPath
      }
    }
  }
`);

const unregisterMutation = parse(`
  mutation UnregisterPushNotificationTarget(
    $input: UnregisterPushNotificationTargetInput!
  ) {
    unregisterPushNotificationTarget(input: $input) {
      __typename
      ... on UnregisterPushNotificationTargetPayload {
        service
        token
        endpoint
        unregistered
      }
      ... on InvalidInputError {
        inputPath
      }
    }
  }
`);

const deprecatedPushAliasesQuery = parse(`
  query DeprecatedPushAliases {
    __schema {
      mutationType {
        fields(includeDeprecated: true) {
          name
          isDeprecated
          deprecationReason
        }
      }
    }
  }
`);

const registerApnsAliasMutation = parse(`
  mutation RegisterApnsDeviceToken($deviceToken: String!) {
    registerApnsDeviceToken(input: { deviceToken: $deviceToken }) {
      __typename
      ... on RegisterApnsDeviceTokenPayload {
        deviceToken
      }
      ... on InvalidInputError {
        inputPath
      }
    }
  }
`);

const unregisterApnsAliasMutation = parse(`
  mutation UnregisterApnsDeviceToken($deviceToken: String!) {
    unregisterApnsDeviceToken(input: { deviceToken: $deviceToken }) {
      __typename
      ... on UnregisterApnsDeviceTokenPayload {
        deviceToken
        unregistered
      }
      ... on InvalidInputError {
        inputPath
      }
    }
  }
`);

const registerFcmAliasMutation = parse(`
  mutation RegisterFcmDeviceToken($deviceToken: String!) {
    registerFcmDeviceToken(input: { deviceToken: $deviceToken }) {
      __typename
      ... on RegisterFcmDeviceTokenPayload {
        deviceToken
      }
      ... on InvalidInputError {
        inputPath
      }
    }
  }
`);

const unregisterFcmAliasMutation = parse(`
  mutation UnregisterFcmDeviceToken($deviceToken: String!) {
    unregisterFcmDeviceToken(input: { deviceToken: $deviceToken }) {
      __typename
      ... on UnregisterFcmDeviceTokenPayload {
        deviceToken
        unregistered
      }
      ... on InvalidInputError {
        inputPath
      }
    }
  }
`);

test("webPushVapidPublicKey returns configured public key or null", async () => {
  const originals = {
    publicKey: process.env.WEB_PUSH_VAPID_PUBLIC_KEY,
    privateKey: process.env.WEB_PUSH_VAPID_PRIVATE_KEY,
    subject: process.env.WEB_PUSH_VAPID_SUBJECT,
  };
  try {
    await withRollback(async (tx) => {
      delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
      delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
      delete process.env.WEB_PUSH_VAPID_SUBJECT;
      clearWebPushEnvConfigCacheForTesting();
      const missingResult = await execute({
        schema,
        document: vapidKeyQuery,
        contextValue: makeGuestContext(tx),
      });
      assert.equal(missingResult.errors, undefined);
      assert.deepEqual(toPlainJson(missingResult.data), {
        webPushVapidPublicKey: null,
      });

      process.env.WEB_PUSH_VAPID_PUBLIC_KEY = " test-vapid-key ";
      process.env.WEB_PUSH_VAPID_PRIVATE_KEY = " test-vapid-private-key ";
      process.env.WEB_PUSH_VAPID_SUBJECT = " mailto:test@example.com ";
      clearWebPushEnvConfigCacheForTesting();
      const configuredResult = await execute({
        schema,
        document: vapidKeyQuery,
        contextValue: makeGuestContext(tx),
      });
      assert.equal(configuredResult.errors, undefined);
      assert.deepEqual(toPlainJson(configuredResult.data), {
        webPushVapidPublicKey: "test-vapid-key",
      });
    });
  } finally {
    if (originals.publicKey == null) {
      delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
    } else {
      process.env.WEB_PUSH_VAPID_PUBLIC_KEY = originals.publicKey;
    }
    if (originals.privateKey == null) {
      delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
    } else {
      process.env.WEB_PUSH_VAPID_PRIVATE_KEY = originals.privateKey;
    }
    if (originals.subject == null) {
      delete process.env.WEB_PUSH_VAPID_SUBJECT;
    } else {
      process.env.WEB_PUSH_VAPID_SUBJECT = originals.subject;
    }
    clearWebPushEnvConfigCacheForTesting();
  }
});

test("registerPushNotificationTarget rejects invalid APNS tokens", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushinvalid",
      name: "GraphQL Push Invalid",
      email: "graphqlpushinvalid@example.com",
    });

    const result = await execute({
      schema,
      document: registerMutation,
      variableValues: {
        input: {
          service: "APNS",
          token: "invalid-token",
        },
      },
      contextValue: makeUserContext(tx, account.account),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), {
      registerPushNotificationTarget: {
        __typename: "InvalidInputError",
        inputPath: "token",
      },
    });
  });
});

test("registerPushNotificationTarget rejects unsafe Web Push subscriptions", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushwebinvalid",
      name: "GraphQL Push Web Invalid",
      email: "graphqlpushwebinvalid@example.com",
    });

    for (const [input, inputPath] of [
      [
        {
          service: "WEB_PUSH",
          endpoint: "https://127.0.0.1/push",
          p256dh: validWebPushP256dh,
          auth: validWebPushAuth,
        },
        "endpoint",
      ],
      [
        {
          service: "WEB_PUSH",
          endpoint: "https://[::ffff:169.254.169.254]/push",
          p256dh: validWebPushP256dh,
          auth: validWebPushAuth,
        },
        "endpoint",
      ],
      [
        {
          service: "WEB_PUSH",
          endpoint: "https://push.example/endpoint",
          p256dh: "@@",
          auth: validWebPushAuth,
        },
        "p256dh",
      ],
      [
        {
          service: "WEB_PUSH",
          endpoint: "https://push.example/endpoint",
          p256dh: "dG9vLXNob3J0",
          auth: validWebPushAuth,
        },
        "p256dh",
      ],
      [
        {
          service: "WEB_PUSH",
          endpoint: "https://push.example/endpoint",
          p256dh: validWebPushP256dh,
          auth: "@@",
        },
        "auth",
      ],
      [
        {
          service: "WEB_PUSH",
          endpoint: "https://push.example/endpoint",
          p256dh: validWebPushP256dh,
          auth: "dG9vLXNob3J0",
        },
        "auth",
      ],
    ] as const) {
      const result = await execute({
        schema,
        document: registerMutation,
        variableValues: { input },
        contextValue: makeUserContext(tx, account.account),
        onError: "NO_PROPAGATE",
      });

      assert.equal(result.errors, undefined);
      assert.deepEqual(toPlainJson(result.data), {
        registerPushNotificationTarget: {
          __typename: "InvalidInputError",
          inputPath,
        },
      });
    }
  });
});

test("unregisterPushNotificationTarget rejects malformed identifiers", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushunregisterinvalid",
      name: "GraphQL Push Unregister Invalid",
      email: "graphqlpushunregisterinvalid@example.com",
    });

    for (const [input, inputPath] of [
      [{ service: "APNS", token: "invalid-token" }, "token"],
      [{ service: "FCM", token: "  " }, "token"],
      [{ service: "WEB_PUSH", endpoint: "  " }, "endpoint"],
    ] as const) {
      const result = await execute({
        schema,
        document: unregisterMutation,
        variableValues: { input },
        contextValue: makeUserContext(tx, account.account),
        onError: "NO_PROPAGATE",
      });

      assert.equal(result.errors, undefined);
      assert.deepEqual(toPlainJson(result.data), {
        unregisterPushNotificationTarget: {
          __typename: "InvalidInputError",
          inputPath,
        },
      });
    }
  });
});

test("registerPushNotificationTarget and unregisterPushNotificationTarget round-trip APNS tokens", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushapns",
      name: "GraphQL Push APNS",
      email: "graphqlpushapns@example.com",
    });
    const context = await makeLiveSessionContext(tx, account.account);

    const registerResult = await execute({
      schema,
      document: registerMutation,
      variableValues: {
        input: {
          service: "APNS",
          token: validApnsToken.toUpperCase(),
        },
      },
      contextValue: context,
      onError: "NO_PROPAGATE",
    });

    assert.equal(registerResult.errors, undefined);
    assert.deepEqual(toPlainJson(registerResult.data), {
      registerPushNotificationTarget: {
        __typename: "RegisterPushNotificationTargetPayload",
        service: "APNS",
        token: validApnsToken,
        endpoint: null,
      },
    });

    const unregisterResult = await execute({
      schema,
      document: unregisterMutation,
      variableValues: {
        input: {
          service: "APNS",
          token: validApnsToken,
        },
      },
      contextValue: context,
      onError: "NO_PROPAGATE",
    });

    assert.equal(unregisterResult.errors, undefined);
    assert.deepEqual(toPlainJson(unregisterResult.data), {
      unregisterPushNotificationTarget: {
        __typename: "UnregisterPushNotificationTargetPayload",
        service: "APNS",
        token: validApnsToken,
        endpoint: null,
        unregistered: true,
      },
    });
  });
});

test("registerPushNotificationTarget and unregisterPushNotificationTarget round-trip Web Push endpoints", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushweb",
      name: "GraphQL Push Web",
      email: "graphqlpushweb@example.com",
    });
    const endpoint = "https://push.example/graphql/endpoint";

    const registerResult = await execute({
      schema,
      document: registerMutation,
      variableValues: {
        input: {
          service: "WEB_PUSH",
          endpoint,
          p256dh: validWebPushP256dh,
          auth: validWebPushAuth,
        },
      },
      contextValue: makeUserContext(tx, account.account),
      onError: "NO_PROPAGATE",
    });

    assert.equal(registerResult.errors, undefined);
    assert.deepEqual(toPlainJson(registerResult.data), {
      registerPushNotificationTarget: {
        __typename: "RegisterPushNotificationTargetPayload",
        service: "WEB_PUSH",
        token: null,
        endpoint,
      },
    });

    const unregisterResult = await execute({
      schema,
      document: unregisterMutation,
      variableValues: {
        input: {
          service: "WEB_PUSH",
          endpoint,
        },
      },
      contextValue: makeUserContext(tx, account.account),
      onError: "NO_PROPAGATE",
    });

    assert.equal(unregisterResult.errors, undefined);
    assert.deepEqual(toPlainJson(unregisterResult.data), {
      unregisterPushNotificationTarget: {
        __typename: "UnregisterPushNotificationTargetPayload",
        service: "WEB_PUSH",
        token: null,
        endpoint,
        unregistered: true,
      },
    });
  });
});

test("legacy APNS and FCM mutations remain available but deprecated", async () => {
  await withRollback(async (tx) => {
    const result = await execute({
      schema,
      document: deprecatedPushAliasesQuery,
      contextValue: makeGuestContext(tx),
    });

    assert.equal(result.errors, undefined);
    const data = toPlainJson(result.data) as {
      __schema: {
        mutationType: {
          fields: {
            name: string;
            isDeprecated: boolean;
            deprecationReason: string | null;
          }[];
        };
      };
    };
    const fields = data.__schema.mutationType.fields;
    const byName = new Map(fields.map((field) => [field.name, field]));

    assert.deepEqual(byName.get("registerApnsDeviceToken"), {
      name: "registerApnsDeviceToken",
      isDeprecated: true,
      deprecationReason:
        "Use `registerPushNotificationTarget` with `service: APNS` instead.",
    });
    assert.deepEqual(byName.get("unregisterApnsDeviceToken"), {
      name: "unregisterApnsDeviceToken",
      isDeprecated: true,
      deprecationReason:
        "Use `unregisterPushNotificationTarget` with `service: APNS` instead.",
    });
    assert.deepEqual(byName.get("registerFcmDeviceToken"), {
      name: "registerFcmDeviceToken",
      isDeprecated: true,
      deprecationReason:
        "Use `registerPushNotificationTarget` with `service: FCM` instead.",
    });
    assert.deepEqual(byName.get("unregisterFcmDeviceToken"), {
      name: "unregisterFcmDeviceToken",
      isDeprecated: true,
      deprecationReason:
        "Use `unregisterPushNotificationTarget` with `service: FCM` instead.",
    });
  });
});

test("legacy APNS mutation aliases round-trip device tokens", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushapnsalias",
      name: "GraphQL Push APNS Alias",
      email: "graphqlpushapnsalias@example.com",
    });
    const context = await makeLiveSessionContext(tx, account.account);

    const registerResult = await execute({
      schema,
      document: registerApnsAliasMutation,
      variableValues: { deviceToken: `<${validApnsToken.toUpperCase()}>` },
      contextValue: context,
      onError: "NO_PROPAGATE",
    });

    assert.equal(registerResult.errors, undefined);
    assert.deepEqual(toPlainJson(registerResult.data), {
      registerApnsDeviceToken: {
        __typename: "RegisterApnsDeviceTokenPayload",
        deviceToken: validApnsToken,
      },
    });

    const unregisterResult = await execute({
      schema,
      document: unregisterApnsAliasMutation,
      variableValues: { deviceToken: validApnsToken },
      contextValue: context,
      onError: "NO_PROPAGATE",
    });

    assert.equal(unregisterResult.errors, undefined);
    assert.deepEqual(toPlainJson(unregisterResult.data), {
      unregisterApnsDeviceToken: {
        __typename: "UnregisterApnsDeviceTokenPayload",
        deviceToken: validApnsToken,
        unregistered: true,
      },
    });
  });
});

test("legacy FCM mutation aliases round-trip device tokens", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushfcmalias",
      name: "GraphQL Push FCM Alias",
      email: "graphqlpushfcmalias@example.com",
    });
    const fcmToken = "fcm-token-alias";

    const registerResult = await execute({
      schema,
      document: registerFcmAliasMutation,
      variableValues: { deviceToken: ` ${fcmToken} ` },
      contextValue: makeUserContext(tx, account.account),
      onError: "NO_PROPAGATE",
    });

    assert.equal(registerResult.errors, undefined);
    assert.deepEqual(toPlainJson(registerResult.data), {
      registerFcmDeviceToken: {
        __typename: "RegisterFcmDeviceTokenPayload",
        deviceToken: fcmToken,
      },
    });

    const unregisterResult = await execute({
      schema,
      document: unregisterFcmAliasMutation,
      variableValues: { deviceToken: fcmToken },
      contextValue: makeUserContext(tx, account.account),
      onError: "NO_PROPAGATE",
    });

    assert.equal(unregisterResult.errors, undefined);
    assert.deepEqual(toPlainJson(unregisterResult.data), {
      unregisterFcmDeviceToken: {
        __typename: "UnregisterFcmDeviceTokenPayload",
        deviceToken: fcmToken,
        unregistered: true,
      },
    });
  });
});

const revokeSessionMutation = parse(`
  mutation RevokeSessionForPush($sessionId: UUID!) {
    revokeSession(sessionId: $sessionId) {
      id
    }
  }
`);

function apnsToken(seed: number): string {
  return seed.toString(16).padStart(2, "0").repeat(32);
}

async function listTargets(
  tx: Parameters<Parameters<typeof withRollback>[0]>[0],
  accountId: Uuid,
) {
  return await tx
    .select({
      service: pushNotificationTargetTable.service,
      token: pushNotificationTargetTable.token,
      sessionId: pushNotificationTargetTable.sessionId,
      apnsEnvironment: pushNotificationTargetTable.apnsEnvironment,
    })
    .from(pushNotificationTargetTable)
    .where(eq(pushNotificationTargetTable.accountId, accountId))
    .orderBy(pushNotificationTargetTable.token);
}

test("registerPushNotificationTarget binds APNS targets to the session and environment", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushenv",
      name: "GraphQL Push Env",
      email: "graphqlpushenv@example.com",
    });
    const context = await makeLiveSessionContext(tx, account.account);
    const sessionId = (await context.session)!.id;

    for (const [token, apnsEnvironment] of [
      [apnsToken(1), "SANDBOX"],
      [apnsToken(2), "PRODUCTION"],
      [apnsToken(3), undefined],
    ] as const) {
      const result = await execute({
        schema,
        document: registerMutation,
        variableValues: {
          input: { service: "APNS", token, apnsEnvironment },
        },
        contextValue: context,
        onError: "NO_PROPAGATE",
      });
      assert.equal(result.errors, undefined);
      assert.equal(
        (
          toPlainJson(result.data) as {
            registerPushNotificationTarget: { __typename: string };
          }
        ).registerPushNotificationTarget.__typename,
        "RegisterPushNotificationTargetPayload",
      );
    }

    assert.deepEqual(await listTargets(tx, account.account.id), [
      {
        service: "apns",
        token: apnsToken(1),
        sessionId,
        apnsEnvironment: "sandbox",
      },
      {
        service: "apns",
        token: apnsToken(2),
        sessionId,
        apnsEnvironment: "production",
      },
      {
        service: "apns",
        token: apnsToken(3),
        sessionId,
        apnsEnvironment: "production",
      },
    ]);
  });
});

test("registerPushNotificationTarget rejects apnsEnvironment for FCM and Web Push", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushenvreject",
      name: "GraphQL Push Env Reject",
      email: "graphqlpushenvreject@example.com",
    });

    for (const input of [
      { service: "FCM", token: "fcm-token", apnsEnvironment: "PRODUCTION" },
      {
        service: "WEB_PUSH",
        endpoint: "https://push.example/env",
        p256dh: validWebPushP256dh,
        auth: validWebPushAuth,
        apnsEnvironment: "SANDBOX",
      },
    ]) {
      const result = await execute({
        schema,
        document: registerMutation,
        variableValues: { input },
        contextValue: makeUserContext(tx, account.account),
        onError: "NO_PROPAGATE",
      });
      assert.equal(result.errors, undefined);
      assert.deepEqual(toPlainJson(result.data), {
        registerPushNotificationTarget: {
          __typename: "InvalidInputError",
          inputPath: "apnsEnvironment",
        },
      });
    }
    assert.deepEqual(await listTargets(tx, account.account.id), []);
  });
});

test("legacy registerApnsDeviceToken binds the token to the session", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushlegacysession",
      name: "GraphQL Push Legacy Session",
      email: "graphqlpushlegacysession@example.com",
    });
    const context = await makeLiveSessionContext(tx, account.account);
    const result = await execute({
      schema,
      document: registerApnsAliasMutation,
      variableValues: { deviceToken: apnsToken(4) },
      contextValue: context,
      onError: "NO_PROPAGATE",
    });
    assert.equal(result.errors, undefined);
    assert.deepEqual(await listTargets(tx, account.account.id), [
      {
        service: "apns",
        token: apnsToken(4),
        sessionId: (await context.session)!.id,
        apnsEnvironment: "production",
      },
    ]);
  });
});

test("revokeSession deletes only the revoked session's APNS targets", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushrevoke",
      name: "GraphQL Push Revoke",
      email: "graphqlpushrevoke@example.com",
    });
    const current = await createSession(kv, {
      accountId: account.account.id,
      authenticationMethod: "passkey",
    });
    const otherDevice = await createSession(kv, {
      accountId: account.account.id,
      authenticationMethod: "passkey",
    });
    const third = await createSession(kv, {
      accountId: account.account.id,
      authenticationMethod: "passkey",
    });
    for (const [seed, sessionId] of [
      [1, current.id],
      [2, otherDevice.id],
      [3, third.id],
    ] as const) {
      await registerPushNotificationTarget(
        tx,
        account.account.id,
        { service: "apns", token: apnsToken(seed) },
        { sessionId },
      );
    }
    await registerPushNotificationTarget(tx, account.account.id, {
      service: "fcm",
      token: "fcm-revoke-token",
    });
    const context = makeUserContext(tx, account.account, {
      kv,
      session: current,
    });

    const revokeOther = await execute({
      schema,
      document: revokeSessionMutation,
      variableValues: { sessionId: otherDevice.id },
      contextValue: context,
      onError: "NO_PROPAGATE",
    });
    assert.equal(revokeOther.errors, undefined);
    assert.deepEqual(toPlainJson(revokeOther.data), {
      revokeSession: { id: otherDevice.id },
    });
    assert.deepEqual(
      (await listTargets(tx, account.account.id)).map((row) => row.token),
      [apnsToken(1), apnsToken(3), "fcm-revoke-token"],
    );

    const revokeOwn = await execute({
      schema,
      document: revokeSessionMutation,
      variableValues: { sessionId: current.id },
      contextValue: context,
      onError: "NO_PROPAGATE",
    });
    assert.equal(revokeOwn.errors, undefined);
    assert.deepEqual(
      (await listTargets(tx, account.account.id)).map((row) => row.token),
      [apnsToken(3), "fcm-revoke-token"],
    );
  });
});

test("revokeSession leaves push targets alone when the session belongs to another account", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const owner = await insertAccountWithActor(tx, {
      username: "graphqlpushrevokeowner",
      name: "GraphQL Push Revoke Owner",
      email: "graphqlpushrevokeowner@example.com",
    });
    const attacker = await insertAccountWithActor(tx, {
      username: "graphqlpushrevokeattacker",
      name: "GraphQL Push Revoke Attacker",
      email: "graphqlpushrevokeattacker@example.com",
    });
    const ownerSession = await createSession(kv, {
      accountId: owner.account.id,
      authenticationMethod: "passkey",
    });
    await registerPushNotificationTarget(
      tx,
      owner.account.id,
      { service: "apns", token: apnsToken(5) },
      { sessionId: ownerSession.id },
    );

    const result = await execute({
      schema,
      document: revokeSessionMutation,
      variableValues: { sessionId: ownerSession.id },
      contextValue: makeUserContext(tx, attacker.account, { kv }),
      onError: "NO_PROPAGATE",
    });
    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), { revokeSession: null });
    assert.equal((await listTargets(tx, owner.account.id)).length, 1);
  });
});

test("GraphQL authentication deletes APNS targets of invalidated sessions", async () => {
  await withRollback(async (tx) => {
    const { kv } = createTestKv();
    const banned = await insertAccountWithActor(tx, {
      username: "graphqlpushbanned",
      name: "GraphQL Push Banned",
      email: "graphqlpushbanned@example.com",
    });
    const organization = await insertAccountWithActor(tx, {
      username: "graphqlpushorg",
      name: "GraphQL Push Org",
      email: "graphqlpushorg@example.com",
      type: "Organization",
    });
    const valid = await insertAccountWithActor(tx, {
      username: "graphqlpushvalid",
      name: "GraphQL Push Valid",
      email: "graphqlpushvalid@example.com",
    });
    const bannedSession = await createSession(kv, {
      accountId: banned.account.id,
      authenticationMethod: "passkey",
    });
    const organizationSession = await createSession(kv, {
      accountId: organization.account.id,
      authenticationMethod: "passkey",
    });
    const validSession = await createSession(kv, {
      accountId: valid.account.id,
      authenticationMethod: "passkey",
    });
    const unrelatedSessionId = generateUuidV7();
    for (const [accountId, seed, sessionId] of [
      [banned.account.id, 6, bannedSession.id],
      [banned.account.id, 7, unrelatedSessionId],
      [organization.account.id, 8, organizationSession.id],
      [valid.account.id, 9, validSession.id],
    ] as const) {
      await registerPushNotificationTarget(
        tx,
        accountId,
        { service: "apns", token: apnsToken(seed) },
        { sessionId },
      );
    }
    await tx
      .update(actorTable)
      .set({
        suspended: new Date("2026-01-01T00:00:00Z"),
        suspendedUntil: null,
      })
      .where(eq(actorTable.id, banned.actor.id));

    const yoga = createYogaServer();
    // Pass only the server context: `makeGuestContext()` also sets `session`
    // and `account` to `undefined`, which would override the identity the
    // server authenticates from the bearer token.
    const {
      altTextGenerator,
      db,
      disk,
      email,
      emailAuth,
      emailFrom,
      fedCtx,
      request,
    } = makeGuestContext(tx, { kv });
    const serverContext: ServerContext = {
      altTextGenerator,
      db,
      kv,
      disk,
      email,
      emailAuth,
      emailFrom,
      fedCtx,
      request,
    };
    for (const [sessionId, viewer] of [
      [bannedSession.id, null],
      [organizationSession.id, null],
      [validSession.id, { username: "graphqlpushvalid" }],
    ] as const) {
      const response = await yoga.fetch(
        new Request("http://localhost/graphql?no-propagate=true", {
          method: "POST",
          headers: {
            authorization: `Bearer ${sessionId}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ query: "{ viewer { username } }" }),
        }),
        serverContext,
      );
      assert.equal(response.status, 200);
      const payload = (await response.json()) as {
        data?: { viewer: { username: string } | null };
        errors?: unknown[];
      };
      assert.equal(payload.errors, undefined);
      assert.deepEqual(payload.data, { viewer });
    }

    assert.deepEqual(
      (await listTargets(tx, banned.account.id)).map((row) => row.token),
      [apnsToken(7)],
    );
    assert.deepEqual(await listTargets(tx, organization.account.id), []);
    assert.deepEqual(
      (await listTargets(tx, valid.account.id)).map((row) => row.token),
      [apnsToken(9)],
    );
  });
});

test("APNS registration reports NotAuthenticatedError when the session is revoked mid-request", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushrevokerace",
      name: "GraphQL Push Revoke Race",
      email: "graphqlpushrevokerace@example.com",
    });
    for (const [document, variableValues, field] of [
      [
        registerMutation,
        { input: { service: "APNS", token: apnsToken(10) } },
        "registerPushNotificationTarget",
      ],
      [
        registerApnsAliasMutation,
        { deviceToken: apnsToken(11) },
        "registerApnsDeviceToken",
      ],
    ] as const) {
      const context = await makeLiveSessionContext(tx, account.account);
      const sessionId = (await context.session)!.id;
      // The request has already authenticated; the session is then revoked
      // (session deletion followed by target deletion) before the write.
      await deleteSession(context.kv, sessionId);
      await deletePushNotificationTargetsForSession(tx, sessionId);
      const result = await execute({
        schema,
        document,
        variableValues,
        contextValue: context,
        onError: "NO_PROPAGATE",
      });
      assert.equal(result.errors, undefined);
      assert.deepEqual(toPlainJson(result.data), {
        [field]: { __typename: "NotAuthenticatedError" },
      });
    }
    assert.deepEqual(await listTargets(tx, account.account.id), []);
  });
});

test("APNS unregistration keeps a token re-registered by a newer session", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushrebind",
      name: "GraphQL Push Rebind",
      email: "graphqlpushrebind@example.com",
    });
    const older = await makeLiveSessionContext(tx, account.account);
    const newer = await makeLiveSessionContext(tx, account.account);
    const newerSessionId = (await newer.session)!.id;
    for (const [document, variableValues, field] of [
      [
        unregisterMutation,
        { input: { service: "APNS", token: apnsToken(12) } },
        "unregisterPushNotificationTarget",
      ],
      [
        unregisterApnsAliasMutation,
        { deviceToken: apnsToken(12) },
        "unregisterApnsDeviceToken",
      ],
    ] as const) {
      for (const context of [older, newer]) {
        await registerPushNotificationTarget(
          tx,
          account.account.id,
          { service: "apns", token: apnsToken(12) },
          { sessionId: (await context.session)!.id },
        );
      }
      const stale = await execute({
        schema,
        document,
        variableValues,
        contextValue: older,
        onError: "NO_PROPAGATE",
      });
      assert.equal(stale.errors, undefined);
      assert.equal(
        (toPlainJson(stale.data) as Record<string, { unregistered: boolean }>)[
          field
        ].unregistered,
        false,
      );
      assert.deepEqual(
        (await listTargets(tx, account.account.id)).map((row) => row.sessionId),
        [newerSessionId],
      );
      const own = await execute({
        schema,
        document,
        variableValues,
        contextValue: newer,
        onError: "NO_PROPAGATE",
      });
      assert.equal(
        (toPlainJson(own.data) as Record<string, { unregistered: boolean }>)[
          field
        ].unregistered,
        true,
      );
      assert.deepEqual(await listTargets(tx, account.account.id), []);
    }
  });
});

test("a revoked session's delayed APNS registration leaves a live session's token alone", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "graphqlpushthree",
      name: "GraphQL Push Three",
      email: "graphqlpushthree@example.com",
    });
    const { kv } = createTestKv();
    const a = await createSession(kv, {
      accountId: account.account.id,
      authenticationMethod: "passkey",
    });
    const b = await createSession(kv, {
      accountId: account.account.id,
      authenticationMethod: "passkey",
    });
    const contextA = makeUserContext(tx, account.account, { kv, session: a });
    const contextB = makeUserContext(tx, account.account, { kv, session: b });
    await deleteSession(kv, a.id);
    await deletePushNotificationTargetsForSession(tx, a.id);
    const variableValues = { input: { service: "APNS", token: apnsToken(13) } };
    const fromB = await execute({
      schema,
      document: registerMutation,
      variableValues,
      contextValue: contextB,
      onError: "NO_PROPAGATE",
    });
    assert.equal(
      (toPlainJson(fromB.data) as Record<string, { __typename: string }>)
        .registerPushNotificationTarget.__typename,
      "RegisterPushNotificationTargetPayload",
    );
    const fromA = await execute({
      schema,
      document: registerMutation,
      variableValues,
      contextValue: contextA,
      onError: "NO_PROPAGATE",
    });
    assert.equal(fromA.errors, undefined);
    assert.deepEqual(toPlainJson(fromA.data), {
      registerPushNotificationTarget: { __typename: "NotAuthenticatedError" },
    });
    assert.deepEqual(
      (await listTargets(tx, account.account.id)).map((row) => row.sessionId),
      [b.id],
    );
  });
});
