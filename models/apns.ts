import process from "node:process";
import timers from "node:timers";
import { getLogger } from "@logtape/logtape";
import { and, eq } from "drizzle-orm";
import {
  ApnsClient,
  ApnsError,
  Errors,
  Host,
  Notification,
  Priority,
  PushType,
} from "apns2";
import type { Database } from "./db.ts";
import { countUnreadNotifications } from "./notification.ts";
import { type ApnsEnvironment, pushNotificationTargetTable } from "./schema.ts";
import {
  buildPushNotificationPayload,
  type PushNotificationPayloadOptions,
} from "./push-notification.ts";
import {
  deleteStalePushNotificationTargets,
  MAX_PUSH_NOTIFICATION_TARGETS_PER_SERVICE,
  pushTargetHasToken,
  registerPushNotificationTarget,
  unregisterPushNotificationTarget,
} from "./push.ts";
import type { Uuid } from "./uuid.ts";

const logger = getLogger(["hackerspub", "models", "apns"]);
const APNS_REQUEST_TIMEOUT_MS = 5000;
const staleErrorReasons = new Set<string>([
  Errors.badDeviceToken,
  Errors.deviceTokenNotForTopic,
  Errors.unregistered,
]);
const configurationErrorReasons = new Set<string>([
  Errors.invalidProviderToken,
  Errors.topicDisallowed,
  Errors.badTopic,
  Errors.missingTopic,
  Errors.badCertificateEnvironment,
  Errors.expiredProviderToken,
]);
export const MAX_APNS_DEVICE_TOKENS_PER_ACCOUNT =
  MAX_PUSH_NOTIFICATION_TARGETS_PER_SERVICE;
export { normalizeApnsDeviceToken } from "./push.ts";

interface ApnsConfig {
  teamId: string;
  keyId: string;
  signingKey: string;
  defaultTopic: string;
  host?: string;
}

export type ApnsNotificationOptions = PushNotificationPayloadOptions;

const apnsClients = new Map<ApnsEnvironment, ApnsClient | null>();
const loggedConfigurationErrorReasons = new Set<string>();
let hasLoggedApnsDisabled = false;

export async function resetApnsStateForTesting(): Promise<void> {
  const clients = [...apnsClients.values()];
  apnsClients.clear();
  loggedConfigurationErrorReasons.clear();
  hasLoggedApnsDisabled = false;
  await Promise.all(clients.map((client) => client?.destroy()));
}

function getEnvString(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value == null || value === "" ? undefined : value;
}

function resolveApnsHost(host: string | undefined): string | undefined {
  if (host == null) return undefined;
  switch (host.toLowerCase()) {
    case "development":
    case "sandbox":
      return Host.development;
    case "production":
    case "prod":
      return Host.production;
    default:
      return host;
  }
}

function getApnsConfig(): ApnsConfig | null {
  const teamId = getEnvString("APNS_TEAM_ID");
  const keyId = getEnvString("APNS_KEY_ID");
  const signingKey = getEnvString("APNS_SIGNING_KEY");
  const defaultTopic = getEnvString("APNS_DEFAULT_TOPIC");
  if (
    teamId == null ||
    keyId == null ||
    signingKey == null ||
    defaultTopic == null
  ) {
    return null;
  }
  return {
    teamId,
    keyId,
    signingKey: signingKey.replaceAll("\\n", "\n"),
    defaultTopic,
    host: resolveApnsHost(getEnvString("APNS_HOST")),
  };
}

function getApnsClient(environment: ApnsEnvironment): ApnsClient | null {
  const cached = apnsClients.get(environment);
  if (cached !== undefined) return cached;
  const config = getApnsConfig();
  if (config == null) {
    if (!hasLoggedApnsDisabled) {
      logger.debug(
        "APNS integration is disabled because APNS_* environment variables are incomplete.",
      );
      hasLoggedApnsDisabled = true;
    }
    apnsClients.set(environment, null);
    return null;
  }
  try {
    const client = new ApnsClient({
      team: config.teamId,
      keyId: config.keyId,
      signingKey: config.signingKey,
      defaultTopic: config.defaultTopic,
      host:
        environment === "sandbox"
          ? Host.development
          : (config.host ?? Host.production),
      // apns2 12.2.0 ignores this option; sendApnsBatch also bounds our wait.
      requestTimeout: APNS_REQUEST_TIMEOUT_MS,
    });
    apnsClients.set(environment, client);
    return client;
  } catch (error) {
    logger.error(
      "Failed to initialize APNS client in {environment}: {errorName}",
      () => ({
        environment,
        errorName: getErrorName(error),
      }),
    );
    apnsClients.set(environment, null);
    return null;
  }
}

export async function registerApnsDeviceToken(
  db: Database,
  accountId: Uuid,
  deviceToken: string,
): ReturnType<typeof registerPushNotificationTarget> {
  return registerPushNotificationTarget(db, accountId, {
    service: "apns",
    token: deviceToken,
  });
}

export async function unregisterApnsDeviceToken(
  db: Database,
  accountId: Uuid,
  deviceToken: string,
): Promise<boolean> {
  return unregisterPushNotificationTarget(db, accountId, {
    service: "apns",
    token: deviceToken,
  });
}

function getErrorName(error: unknown): string {
  // Raw transport and database errors can include tokens or credentials.
  return error instanceof Error ? error.name : "UnknownError";
}

function getDeviceTokenSuffix(deviceToken: string): string {
  return deviceToken.length <= 8 ? "[redacted]" : deviceToken.slice(-8);
}

async function sendApnsBatch(
  client: ApnsClient,
  environment: ApnsEnvironment,
  accountId: Uuid,
  notifications: Notification[],
): Promise<string[]> {
  let cancelTimer: (() => void) | undefined;
  try {
    const results = await Promise.race([
      client.sendMany(notifications),
      new Promise<undefined>((resolve) => {
        const timer = timers.setTimeout(resolve, APNS_REQUEST_TIMEOUT_MS);
        cancelTimer = () => timers.clearTimeout(timer);
      }),
    ]);
    if (results == null) {
      logger.warn(
        "APNS send timed out for account {accountId} in {environment} ({tokenCount} devices)",
        { accountId, environment, tokenCount: notifications.length },
      );
      return [];
    }
    const staleTokens: string[] = [];
    for (const result of results) {
      if (!("error" in result)) continue;
      const { error } = result;
      // apns2 also returns transport errors here despite its declared type.
      if (!(error instanceof ApnsError)) {
        logger.warn(
          "APNS transport error for account {accountId} in {environment}: {errorName}",
          () => ({
            accountId,
            environment,
            errorName: getErrorName(error),
          }),
        );
        continue;
      }
      const { reason } = error;
      if (configurationErrorReasons.has(reason)) {
        if (!loggedConfigurationErrorReasons.has(reason)) {
          loggedConfigurationErrorReasons.add(reason);
          logger.error("APNS configuration error in {environment}: {reason}", {
            environment,
            reason,
          });
        }
        continue;
      }
      const { deviceToken } = error.notification;
      logger.warn(
        "APNS send failed for account {accountId} in {environment}, token suffix {deviceTokenSuffix}: {reason}",
        () => ({
          accountId,
          environment,
          deviceTokenSuffix: getDeviceTokenSuffix(deviceToken),
          reason,
        }),
      );
      if (staleErrorReasons.has(reason)) staleTokens.push(deviceToken);
    }
    return staleTokens;
  } catch (error) {
    logger.warn(
      "APNS batch failed for account {accountId} in {environment}: {errorName}",
      () => ({
        accountId,
        environment,
        errorName: getErrorName(error),
      }),
    );
    return [];
  } finally {
    cancelTimer?.();
  }
}

export async function sendApnsNotification(
  db: Database,
  options: ApnsNotificationOptions,
): Promise<void> {
  try {
    const tokens = (
      await db
        .select({
          token: pushNotificationTargetTable.token,
          apnsEnvironment: pushNotificationTargetTable.apnsEnvironment,
        })
        .from(pushNotificationTargetTable)
        .where(
          and(
            eq(pushNotificationTargetTable.accountId, options.accountId),
            eq(pushNotificationTargetTable.service, "apns"),
          ),
        )
    ).filter(pushTargetHasToken);
    if (tokens.length < 1) return;

    const batches = new Map<
      ApnsEnvironment,
      { client: ApnsClient; tokens: string[] }
    >();
    for (const { token, apnsEnvironment } of tokens) {
      const environment = apnsEnvironment ?? "production";
      const batch = batches.get(environment);
      if (batch != null) {
        batch.tokens.push(token);
      } else {
        const client = getApnsClient(environment);
        if (client != null)
          batches.set(environment, { client, tokens: [token] });
      }
    }
    if (batches.size < 1) return;

    const [{ title, body, data }, badge] = await Promise.all([
      buildPushNotificationPayload(db, options),
      countUnreadNotifications(db, options.accountId),
    ]);
    const emoji =
      typeof options.emoji === "string"
        ? options.emoji
        : (options.emoji?.name ?? null);
    const notificationOptions = {
      alert: { title, body },
      badge,
      sound: "default",
      threadId: options.postId ?? options.type,
      collapseId: options.notificationId,
      expiration: new Date(Date.now() + 24 * 60 * 60 * 1000),
      priority: Priority.immediate,
      type: PushType.alert,
      data: { v: 1, ...data, emoji },
    };
    const staleTokens = await Promise.all(
      Array.from(batches, ([environment, batch]) =>
        sendApnsBatch(
          batch.client,
          environment,
          options.accountId,
          batch.tokens.map(
            (token) => new Notification(token, notificationOptions),
          ),
        ),
      ),
    );
    await deleteStalePushNotificationTargets(
      db,
      options.accountId,
      "apns",
      staleTokens.flat(),
    );
  } catch (error) {
    logger.error(
      "Unexpected APNS error for account {accountId}: {errorName}",
      () => ({
        accountId: options.accountId,
        errorName: getErrorName(error),
      }),
    );
  }
}
