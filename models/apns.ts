import { Buffer } from "node:buffer";
import process from "node:process";
import timers from "node:timers";
import { getLogger } from "@logtape/logtape";
import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  ApnsClient,
  ApnsError,
  Errors,
  Host,
  Notification,
  type NotificationOptions,
  Priority,
  PushType,
} from "apns2";
import type { Database } from "./db.ts";
import { countUnreadNotifications } from "./notification.ts";
import { type ApnsEnvironment, pushNotificationTargetTable } from "./schema.ts";
import {
  buildPushNotificationPayload,
  type PushNotificationPayload,
  type PushNotificationPayloadOptions,
} from "./push-notification.ts";
import {
  MAX_PUSH_NOTIFICATION_TARGETS_PER_SERVICE,
  registerPushNotificationTarget,
  type RegisterPushNotificationTargetOptions,
  unregisterPushNotificationTarget,
} from "./push.ts";
import { withSessionQueryErrorsRedacted } from "./session-query-error.ts";
import type { Uuid } from "./uuid.ts";

const logger = getLogger(["hackerspub", "models", "apns"]);
const APNS_REQUEST_TIMEOUT_MS = 5000;
const staleErrorReasons = new Set<string>([
  Errors.badDeviceToken,
  Errors.unregistered,
]);
// DeviceTokenNotForTopic is reported for every token when APNS_DEFAULT_TOPIC
// is wrong, so it is treated as a configuration error rather than stale.
const configurationErrorReasons = new Set<string>([
  Errors.deviceTokenNotForTopic,
  Errors.invalidProviderToken,
  Errors.topicDisallowed,
  Errors.badTopic,
  Errors.missingTopic,
  Errors.badCertificateEnvironment,
  Errors.expiredProviderToken,
]);
export const MAX_APNS_DEVICE_TOKENS_PER_ACCOUNT =
  MAX_PUSH_NOTIFICATION_TARGETS_PER_SERVICE;
/** APNs rejects alert payloads larger than 4 KiB. */
export const MAX_APNS_PAYLOAD_BYTES = 4096;
/**
 * Longest routing value (actor handle, custom emoji name) copied into the
 * payload.  Longer values are omitted; the app then falls back to opening the
 * notifications tab.
 */
const MAX_APNS_ROUTING_VALUE_BYTES = 256;
/** Optional routing keys, in the order they are dropped to fit the payload. */
const OPTIONAL_APNS_ROUTING_KEYS = ["actorHandle", "postNodeId", "actorId"];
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
let hasLoggedIgnoredSandboxHost = false;

export async function resetApnsStateForTesting(): Promise<void> {
  const clients = [...apnsClients.values()];
  apnsClients.clear();
  loggedConfigurationErrorReasons.clear();
  hasLoggedApnsDisabled = false;
  hasLoggedIgnoredSandboxHost = false;
  await Promise.all(clients.map((client) => client?.destroy()));
}

function getEnvString(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value == null || value === "" ? undefined : value;
}

/**
 * Spellings of Apple's sandbox APNs host, compared after
 * {@link normalizeApnsHost}.  `api.development.push.apple.com` is the name
 * Apple's older documentation used for the same sandbox service.
 */
const sandboxApnsHosts = new Set<string>([
  "development",
  "sandbox",
  Host.development,
  "api.development.push.apple.com",
]);

/**
 * Lowercases a configured host and drops an optional `https://` scheme, port,
 * and trailing dot so that equivalent spellings compare equal.
 */
function normalizeApnsHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "");
}

function isSandboxApnsHost(host: string): boolean {
  return sandboxApnsHosts.has(normalizeApnsHost(host));
}

function resolveApnsHost(host: string | undefined): string | undefined {
  if (host == null) return undefined;
  if (isSandboxApnsHost(host)) return Host.development;
  switch (host.toLowerCase()) {
    case "production":
    case "prod":
      return Host.production;
    default:
      return host;
  }
}

/**
 * Host for production-environment tokens.  `APNS_HOST` may point production
 * tokens at a custom endpoint, but never at Apple's sandbox host: the sandbox
 * rejects production tokens with `BadDeviceToken`, which would make stale
 * cleanup delete valid registrations.  A legacy sandbox `APNS_HOST` is
 * therefore ignored with a warning logged once per process.
 */
function getProductionApnsHost(configuredHost: string | undefined): string {
  if (configuredHost == null) return Host.production;
  if (!isSandboxApnsHost(configuredHost)) return configuredHost;
  if (!hasLoggedIgnoredSandboxHost) {
    logger.warn(
      "Ignoring APNS_HOST {configuredHost} for production APNs tokens because " +
        "it is Apple's sandbox host; using {host} instead.  Remove the legacy " +
        "sandbox APNS_HOST setting.",
      () => ({
        configuredHost: getEnvString("APNS_HOST") ?? configuredHost,
        host: Host.production,
        environment: "production",
      }),
    );
    hasLoggedIgnoredSandboxHost = true;
  }
  return Host.production;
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
          : getProductionApnsHost(config.host),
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
  options: RegisterPushNotificationTargetOptions = {},
): ReturnType<typeof registerPushNotificationTarget> {
  return registerPushNotificationTarget(
    db,
    accountId,
    { service: "apns", token: deviceToken },
    options,
  );
}

/**
 * Removes an APNs token owned by `accountId` that is bound to `sessionId` or
 * to no session (a legacy registration).  A token re-registered by another
 * session is kept.
 */
export async function unregisterApnsDeviceToken(
  db: Database,
  accountId: Uuid,
  deviceToken: string,
  sessionId: Uuid,
): Promise<boolean> {
  return unregisterPushNotificationTarget(
    db,
    accountId,
    { service: "apns", token: deviceToken },
    { sessionId },
  );
}

function getErrorName(error: unknown): string {
  // Raw transport and database errors can include tokens or credentials.
  return error instanceof Error ? error.name : "UnknownError";
}

function getDeviceTokenSuffix(deviceToken: string): string {
  return deviceToken.length <= 8 ? "[redacted]" : deviceToken.slice(-8);
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Size of the JSON body apns2 sends for `options` (the token is a header). */
function getApnsPayloadBytes(options: NotificationOptions): number {
  return utf8Length(
    JSON.stringify(new Notification("", options).buildApnsOptions()),
  );
}

/**
 * Builds apns2 notification options that serialize to at most
 * {@link MAX_APNS_PAYLOAD_BYTES}.  Oversized routing values are omitted first;
 * if the payload is still too large, the post preview line is dropped, then
 * the optional routing keys, and finally the alert body is truncated.  Returns
 * `null` if even that does not fit.
 */
export function buildApnsNotificationOptions(
  {
    title,
    body,
    data,
  }: Pick<PushNotificationPayload, "title" | "body" | "data">,
  badge: number,
  options: Pick<
    ApnsNotificationOptions,
    "notificationId" | "type" | "postId" | "emoji"
  >,
): NotificationOptions | null {
  const emojiName =
    typeof options.emoji === "string"
      ? options.emoji
      : (options.emoji?.name ?? null);
  const emoji =
    emojiName != null && utf8Length(emojiName) <= MAX_APNS_ROUTING_VALUE_BYTES
      ? emojiName
      : null;
  const payloadData: Record<string, unknown> = { v: 1, ...data, emoji };
  if (
    data.actorHandle != null &&
    utf8Length(data.actorHandle) > MAX_APNS_ROUTING_VALUE_BYTES
  ) {
    delete payloadData.actorHandle;
  }
  const alert = { title, body };
  const notificationOptions = {
    alert,
    badge,
    sound: "default",
    threadId: options.postId ?? options.type,
    collapseId: options.notificationId,
    expiration: new Date(Date.now() + 24 * 60 * 60 * 1000),
    priority: Priority.immediate,
    type: PushType.alert,
    data: payloadData,
  } satisfies NotificationOptions;
  const fits = () =>
    getApnsPayloadBytes(notificationOptions) <= MAX_APNS_PAYLOAD_BYTES;
  if (fits()) return notificationOptions;

  // The body is `<generic>\n<preview>` when a preview exists; the preview is
  // whitespace-normalized, so it never contains a line break itself.
  const previewStart = alert.body.lastIndexOf("\n");
  if (previewStart >= 0) {
    alert.body = alert.body.slice(0, previewStart);
    if (fits()) return notificationOptions;
  }
  for (const key of OPTIONAL_APNS_ROUTING_KEYS) {
    if (!(key in payloadData)) continue;
    delete payloadData[key];
    if (fits()) return notificationOptions;
  }

  const characters = Array.from(alert.body);
  while (characters.length > 0) {
    const excess =
      getApnsPayloadBytes(notificationOptions) - MAX_APNS_PAYLOAD_BYTES;
    if (excess <= 0) return notificationOptions;
    // Remove at least `excess` serialized bytes plus room for the ellipsis;
    // JSON escaping can make a character several bytes longer on the wire.
    let removed = 0;
    while (characters.length > 0 && removed < excess + 3) {
      removed += utf8Length(JSON.stringify(characters.pop()!)) - 2;
    }
    alert.body = characters.length > 0 ? `${characters.join("")}...` : "";
  }
  return fits() ? notificationOptions : null;
}

/** An APNs target as observed when a notification was sent to it. */
interface ApnsSendTarget {
  readonly token: string;
  readonly sessionId: Uuid;
}

interface StaleApnsTargets {
  readonly environment: ApnsEnvironment;
  readonly targets: readonly ApnsSendTarget[];
}

/**
 * Deletes APNs targets that APNs reported as stale for `environment`.  Only
 * rows still matching the registration the notification was sent to (same
 * token, environment, and session) are removed, so a token that was
 * re-registered for the other environment or by another session while the
 * send was in flight is kept.  Rows without an environment are treated as
 * production.
 */
async function deleteStaleApnsTargets(
  db: Database,
  accountId: Uuid,
  { environment, targets }: StaleApnsTargets,
): Promise<void> {
  if (targets.length < 1) return;
  // The condition binds session IDs, so keep them out of query errors.
  await withSessionQueryErrorsRedacted(() =>
    db
      .delete(pushNotificationTargetTable)
      .where(
        and(
          eq(pushNotificationTargetTable.accountId, accountId),
          eq(pushNotificationTargetTable.service, "apns"),
          or(
            ...targets.map(({ token, sessionId }) =>
              and(
                eq(pushNotificationTargetTable.token, token),
                eq(pushNotificationTargetTable.sessionId, sessionId),
              ),
            ),
          ),
          environment === "production"
            ? or(
                eq(pushNotificationTargetTable.apnsEnvironment, "production"),
                isNull(pushNotificationTargetTable.apnsEnvironment),
              )
            : eq(pushNotificationTargetTable.apnsEnvironment, environment),
        ),
      ),
  );
}

async function sendApnsBatch(
  client: ApnsClient,
  environment: ApnsEnvironment,
  accountId: Uuid,
  targets: readonly ApnsSendTarget[],
  notificationOptions: NotificationOptions,
): Promise<StaleApnsTargets> {
  const noStaleTargets = { environment, targets: [] };
  const sessionIds = new Map(
    targets.map(({ token, sessionId }) => [token, sessionId] as const),
  );
  const notifications = targets.map(
    ({ token }) => new Notification(token, notificationOptions),
  );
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
      return noStaleTargets;
    }
    const staleTargets: ApnsSendTarget[] = [];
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
      const sessionId = sessionIds.get(deviceToken);
      if (staleErrorReasons.has(reason) && sessionId != null) {
        staleTargets.push({ token: deviceToken, sessionId });
      }
    }
    return { environment, targets: staleTargets };
  } catch (error) {
    logger.warn(
      "APNS batch failed for account {accountId} in {environment}: {errorName}",
      () => ({
        accountId,
        environment,
        errorName: getErrorName(error),
      }),
    );
    return noStaleTargets;
  } finally {
    cancelTimer?.();
  }
}

/**
 * Selects the APNs targets of `accountId` that may receive notifications.
 * Legacy targets registered before session binding are skipped until the app
 * registers them again while signed in.
 *
 * Sessions expire silently in the key-value store, which this path does not
 * read, so targets whose session has passed its stored expiry are skipped as
 * well (and left for `prunePushNotificationTargetsForEndedSessions()` in
 * push-session.ts to remove).  The expiry is compared with the database clock
 * at the time of the statement rather than of the enclosing transaction, so a
 * send inside a long transaction does not see an earlier time.
 */
function selectSessionBoundApnsTargets(db: Database, accountId: Uuid) {
  return db
    .select({
      token: pushNotificationTargetTable.token,
      sessionId: pushNotificationTargetTable.sessionId,
      apnsEnvironment: pushNotificationTargetTable.apnsEnvironment,
    })
    .from(pushNotificationTargetTable)
    .where(
      and(
        eq(pushNotificationTargetTable.accountId, accountId),
        eq(pushNotificationTargetTable.service, "apns"),
        isNotNull(pushNotificationTargetTable.token),
        isNotNull(pushNotificationTargetTable.sessionId),
        gt(
          pushNotificationTargetTable.sessionExpires,
          sql`statement_timestamp()`,
        ),
      ),
    );
}

export async function sendApnsNotification(
  db: Database,
  options: ApnsNotificationOptions,
): Promise<void> {
  try {
    // Cheap check so no payload is built for accounts without APNs targets.
    const candidates = await selectSessionBoundApnsTargets(
      db,
      options.accountId,
    ).limit(1);
    if (candidates.length < 1) return;

    const [payload, badge] = await Promise.all([
      buildPushNotificationPayload(db, options),
      countUnreadNotifications(db, options.accountId),
    ]);
    const notificationOptions = buildApnsNotificationOptions(
      payload,
      badge,
      options,
    );
    if (notificationOptions == null) {
      logger.error(
        "APNS payload for notification {notificationId} of account {accountId} " +
          "exceeds {maxBytes} bytes; not sending it.",
        {
          notificationId: options.notificationId,
          accountId: options.accountId,
          maxBytes: MAX_APNS_PAYLOAD_BYTES,
        },
      );
      return;
    }

    // Select the targets again right before sending: building the payload
    // takes time, and a target revoked or re-registered by another account
    // in the meantime must not receive this account's preview.
    const batches = new Map<
      ApnsEnvironment,
      { client: ApnsClient; targets: ApnsSendTarget[] }
    >();
    for (const {
      token,
      sessionId,
      apnsEnvironment,
    } of await selectSessionBoundApnsTargets(db, options.accountId)) {
      if (token == null || sessionId == null) continue;
      const environment = apnsEnvironment ?? "production";
      const batch = batches.get(environment);
      if (batch != null) {
        batch.targets.push({ token, sessionId });
      } else {
        const client = getApnsClient(environment);
        if (client != null) {
          batches.set(environment, { client, targets: [{ token, sessionId }] });
        }
      }
    }
    if (batches.size < 1) return;

    const staleTargets = await Promise.all(
      Array.from(batches, ([environment, batch]) =>
        sendApnsBatch(
          batch.client,
          environment,
          options.accountId,
          batch.targets,
          notificationOptions,
        ),
      ),
    );
    for (const stale of staleTargets) {
      await deleteStaleApnsTargets(db, options.accountId, stale);
    }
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
