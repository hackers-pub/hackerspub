import {
  consumeRecoveryCode,
  createRecoveryRegistrationGrant,
} from "@hackerspub/models/account-security";
import { createHash } from "node:crypto";
import { getAccountSecurityMessage } from "./account-security-message.ts";
import { accountTable } from "@hackerspub/models/schema";
import { eq } from "drizzle-orm";
import { negotiateLocale } from "@hackerspub/models/i18n";
import {
  getAuthenticationOptions,
  type PasskeyPlatform,
  resolvePasskeyOrigins,
  verifyAuthentication,
} from "@hackerspub/models/passkey";
import { isActorBanned } from "@hackerspub/models/moderation";
import { deletePushNotificationTargetsForSession } from "@hackerspub/models/push";
import {
  createSession,
  deleteSession,
  getSession,
} from "@hackerspub/models/session";
import { consumeAuthThrottle } from "@hackerspub/models/auth-throttle";
import {
  createEmailSigninToken,
  EmailLoginUnavailableError,
  deleteSigninToken,
  EXPIRATION,
  getSigninToken,
  type SigninToken,
} from "@hackerspub/models/signin";
import type { Uuid } from "@hackerspub/models/uuid";
import { getLogger } from "@logtape/logtape";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { escape } from "es-toolkit";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createMessage, type Message } from "@upyo/core";
import { sql } from "drizzle-orm";
import { createGraphQLError } from "graphql-yoga";
import { parseTemplate } from "url-template";
import { Account } from "./account.ts";
import { builder } from "./builder.ts";
import { SessionRef } from "./session.ts";

const readTextFile = (path: string | URL) => readFile(path, "utf8");

const logger = getLogger(["hackerspub", "graphql", "login"]);

class AccountNotFoundError extends Error {
  public readonly query: string;

  public constructor(query: string) {
    super(`Account not found`);
    this.query = query;
  }
}

builder.objectType(AccountNotFoundError, {
  name: "AccountNotFoundError",
  fields: (t) => ({
    query: t.exposeString("query"),
  }),
});

builder.objectType(EmailLoginUnavailableError, {
  name: "EmailLoginUnavailableError",
  description:
    "Returned by `loginByUsername` when a personal account exists but has no verified email address. Email sign-in is unavailable; an already registered passkey may still authenticate the account. Email-address lookup retains its generic not-found response.",
  fields: (t) => ({
    emailLoginUnavailable: t.boolean({
      description:
        "Always `true`: no verification code was issued because the account has no verified email address.",
      resolve: () => true,
    }),
  }),
});

class AccountBannedError extends Error {
  public readonly since: Date;

  public constructor(since: Date) {
    super(`Account is permanently suspended`);
    this.since = since;
  }
}

builder.objectType(AccountBannedError, {
  name: "AccountBannedError",
  description:
    "Returned by `completeLoginChallenge` and `loginByPasskey` when the " +
    "credential is valid but the account is permanently suspended (banned). " +
    "It is deliberately distinct from a `null` result (which means the " +
    "credential itself was wrong) so the client can show a ban-specific " +
    "message rather than a generic failure. Temporary suspension only " +
    "restricts writing, not signing in, so it never produces this error.",
  fields: (t) => ({
    since: t.expose("since", {
      type: "DateTime",
      description:
        "When the permanent suspension took effect (the banned actor's " +
        "`suspended` timestamp).",
    }),
  }),
});

class LoginRateLimitedError extends Error {
  readonly retryAfter: number;

  constructor(retryAfter: number) {
    super("Too many sign-in email requests.");
    this.name = "LoginRateLimitedError";
    this.retryAfter = retryAfter;
  }
}

builder.objectType(LoginRateLimitedError, {
  name: "LoginRateLimitedError",
  description:
    "Returned when the sign-in email throttle rejects this request. Wait `retryAfter` seconds before trying again.",
  fields: (t) => ({
    retryAfter: t.exposeInt("retryAfter", {
      description: "Seconds until the throttle window resets.",
    }),
  }),
});

class LoginEmailDeliveryFailedError extends Error {
  constructor() {
    super("The sign-in email could not be delivered.");
    this.name = "LoginEmailDeliveryFailedError";
  }
}

builder.objectType(LoginEmailDeliveryFailedError, {
  name: "LoginEmailDeliveryFailedError",
  description:
    "Returned when no sign-in message was accepted by the email provider. The challenge may still be retried with a new request.",
  fields: (t) => ({
    emailDeliveryFailed: t.boolean({
      description:
        "Always `true`: the provider did not accept any sign-in message.",
      resolve: () => true,
    }),
  }),
});

interface LoginChallenge {
  accountId: Uuid;
  token: Uuid;
  created: Date;
}

function getLoginIpAddress(
  connectionInfo:
    | { remoteAddr?: { transport: string; hostname?: string } }
    | undefined,
): string {
  const remoteAddr = connectionInfo?.remoteAddr;
  return remoteAddr?.transport === "tcp" && remoteAddr.hostname != null
    ? remoteAddr.hostname
    : "unknown";
}

async function enforceLoginThrottle(
  db: import("@hackerspub/models/db").Database,
  accountId: Uuid,
  ipAddress: string,
): Promise<void> {
  const ipHash = createHash("sha256").update(ipAddress).digest("hex");
  const throttles = [
    {
      key: `login:account:${accountId}:minute`,
      limit: 1,
      windowMilliseconds: 60_000,
    },
    {
      key: `login:account:${accountId}:hour`,
      limit: 3,
      windowMilliseconds: 3_600_000,
    },
    {
      key: `login:ip:${ipHash}:hour`,
      limit: 10,
      windowMilliseconds: 3_600_000,
    },
  ];
  for (const throttle of throttles) {
    const result = await consumeAuthThrottle(
      db,
      throttle.key,
      throttle.limit,
      throttle.windowMilliseconds,
    );
    if (!result.allowed) {
      throw new LoginRateLimitedError(result.retryAfterSeconds);
    }
  }
}

const LoginChallengeRef = builder.objectRef<LoginChallenge>("LoginChallenge");

LoginChallengeRef.implement({
  description: "A login challenge for an account.",
  fields: (t) => ({
    token: t.expose("token", { type: "UUID" }),
    created: t.expose("created", { type: "DateTime" }),
    account: t.field({
      type: Account,
      async resolve(challenge, _, ctx) {
        const account = await ctx.db.query.accountTable.findFirst({
          where: { id: challenge.accountId },
          with: { actor: true },
        });
        return account!;
      },
    }),
  }),
});

const RecoveryLoginPayload = builder
  .objectRef<{
    session: import("@hackerspub/models/session").Session;
    registrationToken: string;
  }>("RecoveryLoginPayload")
  .implement({
    description:
      "Successful one-time recovery login. Email sign-in remains disabled; the separate registration token authorizes one new passkey for ten minutes.",
    fields: (t) => ({
      session: t.expose("session", {
        type: SessionRef,
        description:
          "Recovery session to use as the cookie or bearer token before registering a replacement passkey. It cannot authorize a security-setting change by itself.",
      }),
      registrationToken: t.exposeString("registrationToken", {
        description:
          "Single-use passkey registration grant, bound to this session and security generation for ten minutes. Keep only in temporary client memory; submit as `verifyPasskeyRegistration.recoveryRegistrationToken`.",
      }),
    }),
  });

builder.mutationFields((t) => ({
  loginByRecoveryCode: t.field({
    type: RecoveryLoginPayload,
    nullable: true,
    description:
      "Use a saved one-time recovery code to sign in when all passkeys are unavailable. Returns `null` for missing accounts, disabled recovery, wrong or consumed codes, or throttled requests; valid banned credentials return `AccountBannedError`. Email never becomes a recovery method.",
    errors: {
      types: [AccountBannedError],
      union: {
        description:
          "A recovery session and one-time registration grant, or a ban error. Invalid credentials return `null`.",
      },
    },
    args: {
      username: t.arg.string({
        required: true,
        description: "Public username of the personal account to recover.",
      }),
      code: t.arg.string({
        required: true,
        description:
          "One saved 128-bit code. Hexadecimal letters are case-insensitive; spaces and hyphens are ignored.",
      }),
    },
    async resolve(_, args, ctx) {
      if (args.username.length > 50 || args.code.length > 128) return null;
      const remoteAddr = ctx.connectionInfo?.remoteAddr;
      const ipAddress =
        remoteAddr?.transport === "tcp" ? remoteAddr.hostname : "unknown";
      // Best-effort abuse control applied uniformly before account lookup. High
      // code entropy and atomic consumption provide the security boundary.
      const key =
        "account-security/recovery-attempts/" +
        createHash("sha256")
          .update(`${args.username}:${ipAddress}`)
          .digest("hex");
      const attempts = await ctx.kv.get<{ count: number; expires: number }>(
        key,
      );
      const now = Date.now();
      if (attempts != null && attempts.expires > now && attempts.count >= 10)
        return null;
      await ctx.kv.set(
        key,
        {
          count:
            attempts != null && attempts.expires > now ? attempts.count + 1 : 1,
          expires:
            attempts != null && attempts.expires > now
              ? attempts.expires
              : now + 60000,
        },
        60000,
      );
      return await ctx.db.transaction(async (tx) => {
        const [account] = await tx
          .select()
          .from(accountTable)
          .where(eq(accountTable.username, args.username))
          .for("update");
        if (
          account?.kind !== "personal" ||
          !(await consumeRecoveryCode(tx, account, args.code))
        )
          return null;
        const actor = await tx.query.actorTable.findFirst({
          where: { accountId: account.id },
          columns: { id: true, suspended: true, suspendedUntil: true },
        });
        if (actor != null && isActorBanned(actor))
          throw new AccountBannedError(actor.suspended!);
        const session = await createSession(ctx.kv, {
          accountId: account.id,
          authenticationMethod: "recovery",
          emailSessionGeneration: account.emailSessionGeneration,
          ipAddress:
            remoteAddr?.transport === "tcp" ? remoteAddr.hostname : undefined,
          userAgent: ctx.request.headers.get("User-Agent"),
        });
        const registrationToken = await createRecoveryRegistrationGrant(
          ctx.kv,
          account,
          session,
        );
        return { session, registrationToken };
      });
    },
  }),

  loginByUsername: t.field({
    type: LoginChallengeRef,
    description:
      "Initiate passwordless sign-in by username. Sends a magic link to " +
      "all verified email addresses when email sign-in is enabled; otherwise sends a passkey-only notice with an indistinguishable, unusable challenge. The link embeds `{token}` and " +
      "`{code}` as URI Template variables in `verifyUrl`. Complete the " +
      "flow by calling `completeLoginChallenge` with those values. An existing account without verified email addresses returns `EmailLoginUnavailableError`.",
    errors: {
      types: [
        AccountNotFoundError,
        EmailLoginUnavailableError,
        LoginRateLimitedError,
        LoginEmailDeliveryFailedError,
      ],
      union: {
        name: "LoginResult",
      },
      result: {
        name: "LoginSuccess",
      },
    },
    args: {
      username: t.arg.string({
        required: true,
        description: "The username of the account to sign in.",
      }),
      locale: t.arg({
        type: "Locale",
        required: true,
        description: "The locale for the sign-in email.",
      }),
      verifyUrl: t.arg({
        type: "URITemplate",
        required: true,
        description:
          "The RFC 6570-compliant URI Template for the verification link.  Available variabvles: `{token}` and `{code}`.",
      }),
    },
    async resolve(_, args, ctx) {
      const account = await ctx.db.query.accountTable.findFirst({
        columns: {
          id: true,
          username: true,
        },
        with: { emails: true },
        where: { username: args.username, kind: "personal" },
      });
      if (account == null) {
        throw new AccountNotFoundError(args.username);
      }
      const token = await createEmailSigninToken(ctx.db, ctx.kv, account.id);
      if (token == null) throw new AccountNotFoundError(args.username);
      try {
        await enforceLoginThrottle(
          ctx.db,
          account.id,
          getLoginIpAddress(ctx.connectionInfo),
        );
      } catch (error) {
        await deleteSigninToken(ctx.kv, token.token);
        throw error;
      }
      const messages: Message[] = [];
      for (const email of token.emails) {
        const message = token.emailLoginEnabled
          ? await getEmailMessage({
              from: ctx.emailFrom,
              locale: args.locale,
              to: email,
              verifyUrlTemplate: args.verifyUrl,
              token,
            })
          : await getAccountSecurityMessage({
              from: ctx.emailFrom,
              to: email,
              locale: args.locale,
              username: account.username,
              kind: "emailLoginDisabled",
            });
        messages.push(message);
      }
      let accepted = 0;
      for await (const receipt of ctx.emailAuth.sendMany(messages)) {
        if (receipt.successful) {
          accepted++;
        } else {
          logger.error("Failed to send a login email: {errors}", {
            errors: receipt.errorMessages,
          });
        }
      }
      if (accepted < 1) throw new LoginEmailDeliveryFailedError();
      return {
        accountId: token.accountId,
        token: token.token,
        created: token.created,
      };
    },
  }),

  loginByEmail: t.field({
    type: LoginChallengeRef,
    description:
      "Initiate passwordless email sign-in. Sends a magic link to the " +
      "matching account's email address when enabled; otherwise sends a passkey-only notice with an indistinguishable, unusable challenge. The link embeds `{token}` and " +
      "`{code}` as URI Template variables in `verifyUrl`. Complete the " +
      "flow by calling `completeLoginChallenge` with those values.",
    errors: {
      types: [
        AccountNotFoundError,
        EmailLoginUnavailableError,
        LoginRateLimitedError,
        LoginEmailDeliveryFailedError,
      ],
      union: {
        name: "LoginResult",
      },
      result: {
        name: "LoginSuccess",
      },
    },
    args: {
      email: t.arg.string({
        required: true,
        description: "The email of the account to sign in.",
      }),
      locale: t.arg({
        type: "Locale",
        required: true,
        description: "The locale for the sign-in email.",
      }),
      verifyUrl: t.arg({
        type: "URITemplate",
        required: true,
        description:
          "The RFC 6570-compliant URI Template for the verification link.  Available variabvles: `{token}` and `{code}`.",
      }),
    },
    async resolve(_, args, ctx) {
      let account = await ctx.db.query.accountTable.findFirst({
        columns: {
          id: true,
          username: true,
        },
        with: { emails: true },
        where: {
          kind: "personal",
          emails: { email: args.email, verified: { isNotNull: true } },
        },
      });
      if (account == null) {
        account = await ctx.db.query.accountTable.findFirst({
          where: {
            kind: "personal",
            emails: {
              verified: { isNotNull: true },
              RAW(t) {
                return sql`lower(${t.email}) = lower(${args.email})`;
              },
            },
          },
          with: { emails: true },
        });
      }
      if (account == null) {
        throw new AccountNotFoundError(args.email);
      }
      const token = await createEmailSigninToken(
        ctx.db,
        ctx.kv,
        account.id,
        args.email,
      );
      if (token == null) throw new AccountNotFoundError(args.email);
      try {
        await enforceLoginThrottle(
          ctx.db,
          account.id,
          getLoginIpAddress(ctx.connectionInfo),
        );
      } catch (error) {
        await deleteSigninToken(ctx.kv, token.token);
        throw error;
      }
      const messages: Message[] = [];
      for (const email of token.emails) {
        const message = token.emailLoginEnabled
          ? await getEmailMessage({
              from: ctx.emailFrom,
              locale: args.locale,
              to: email,
              verifyUrlTemplate: args.verifyUrl,
              token,
            })
          : await getAccountSecurityMessage({
              from: ctx.emailFrom,
              to: email,
              locale: args.locale,
              username: account.username,
              kind: "emailLoginDisabled",
            });
        messages.push(message);
      }
      let accepted = 0;
      for await (const receipt of ctx.emailAuth.sendMany(messages)) {
        if (receipt.successful) {
          accepted++;
        } else {
          logger.error("Failed to send a login email: {errors}", {
            errors: receipt.errorMessages,
          });
        }
      }
      if (accepted < 1) throw new LoginEmailDeliveryFailedError();
      return {
        accountId: token.accountId,
        token: token.token,
        created: token.created,
      };
    },
  }),

  completeLoginChallenge: t.field({
    type: SessionRef,
    nullable: true,
    description:
      "Exchange the `(token, code)` pair from a magic link email for a " +
      "session. Returns `null` when the challenge does not exist or the " +
      "code does not match, email sign-in is disabled, or email credentials were revoked, and `AccountBannedError` when the credential is " +
      "valid but the account is permanently suspended (banned). The returned " +
      "`Session.id` is the bearer token to include in the `Authorization` " +
      "header for subsequent authenticated requests.",
    errors: {
      types: [AccountBannedError],
      union: {
        description:
          "The result of `completeLoginChallenge`: a `Session` on success, " +
          "or `AccountBannedError` when the credential is valid but the " +
          "account is permanently suspended (banned). The field itself is " +
          "`null` when the token does not exist or the code does not match.",
      },
    },
    args: {
      token: t.arg({
        type: "UUID",
        required: true,
        description: "The token of the login challenge.",
      }),
      code: t.arg.string({
        required: true,
        description: "The code of the login challenge.",
      }),
    },
    async resolve(_, args, ctx) {
      const token = await getSigninToken(ctx.kv, args.token);
      if (token == null || token.code !== args.code) return null;
      return await ctx.db.transaction(async (tx) => {
        await tx
          .select({ id: accountTable.id })
          .from(accountTable)
          .where(eq(accountTable.id, token.accountId))
          .for("update");
        const currentToken = await getSigninToken(ctx.kv, args.token);
        if (currentToken == null || currentToken.code !== args.code)
          return null;
        const account = await tx.query.accountTable.findFirst({
          where: { id: token.accountId },
          columns: {
            kind: true,
            emailCredentialsChanged: true,
            emailLoginEnabled: true,
            emailSessionGeneration: true,
          },
          with: { emails: true },
        });
        if (account?.kind !== "personal" || !account.emailLoginEnabled) {
          await deleteSigninToken(ctx.kv, token.token);
          return null;
        }
        const tokenCreated = new Date(token.created).getTime();
        const credentialRemoved = account.emailCredentialsChanged;
        if (
          !Number.isFinite(tokenCreated) ||
          (token.emailCredentialsChanged !== undefined
            ? token.emailCredentialsChanged !==
              (credentialRemoved?.getTime() ?? null)
            : credentialRemoved != null &&
              tokenCreated <= credentialRemoved.getTime()) ||
          (token.emails != null &&
            !account.emails.some(
              (email) =>
                email.verified != null && token.emails!.includes(email.email),
            ))
        ) {
          await deleteSigninToken(ctx.kv, token.token);
          return null;
        }
        // A permanently suspended (banned) account cannot log in at all;
        // temporary suspension only restricts writing, not signing in.
        const actor = await tx.query.actorTable.findFirst({
          where: { accountId: token.accountId },
          columns: { id: true, suspended: true, suspendedUntil: true },
        });
        if (actor != null && isActorBanned(actor)) {
          throw new AccountBannedError(actor.suspended!);
        }
        const remoteAddr = ctx.connectionInfo?.remoteAddr;
        await deleteSigninToken(ctx.kv, token.token);
        return await createSession(ctx.kv, {
          accountId: token.accountId,
          authenticationMethod: "email",
          emailSessionGeneration: account.emailSessionGeneration,
          ipAddress:
            remoteAddr?.transport === "tcp" ? remoteAddr.hostname : undefined,
          userAgent: ctx.request.headers.get("User-Agent"),
        });
      });
    },
  }),

  revokeSession: t.field({
    description: "Revoke a session by its ID.",
    type: SessionRef,
    nullable: true,
    args: {
      sessionId: t.arg({
        type: "UUID",
        required: true,
        description: "The ID of the session to log out.",
      }),
    },
    async resolve(_, args, ctx) {
      const currentSession = await ctx.session;
      if (currentSession == null) return null;
      const session = await getSession(ctx.kv, args.sessionId);
      if (session?.accountId !== currentSession.accountId) return null;
      else if (!(await deleteSession(ctx.kv, args.sessionId))) return null;
      // The revoked session may be another device of the same account, so
      // clean up by the revoked session id rather than the current one.
      try {
        await deletePushNotificationTargetsForSession(ctx.db, args.sessionId);
      } catch (error) {
        logger.error(
          "Failed to delete push notification targets of revoked session " +
            "{sessionId}: {error}",
          { sessionId: args.sessionId, accountId: session.accountId, error },
        );
      }
      return session;
    },
  }),

  getPasskeyAuthenticationOptions: t.field({
    type: "JSON",
    description:
      "Generate WebAuthn authentication options requiring user verification " +
      "for passkey sign-in without a username. " +
      "Pass a fresh client-generated UUID as `sessionId`; this same " +
      "`sessionId` must be passed back to `loginByPasskey`.",
    args: {
      sessionId: t.arg({
        type: "UUID",
        required: true,
        description: "Temporary session ID for passkey authentication.",
      }),
    },
    async resolve(_, args, ctx) {
      const options = await getAuthenticationOptions(
        ctx.kv,
        ctx.fedCtx.canonicalOrigin,
        args.sessionId as Uuid,
      );
      return options;
    },
  }),

  loginByPasskey: t.field({
    type: SessionRef,
    nullable: true,
    description:
      "Authenticate using a WebAuthn passkey. First call " +
      "`getPasskeyAuthenticationOptions` with a fresh `sessionId` UUID, " +
      "then pass the authenticator's response back here as " +
      "`authenticationResponse`. Returns `null` when verification fails, and " +
      "`AccountBannedError` when the passkey is valid but the account is " +
      "permanently suspended (banned).",
    errors: {
      types: [AccountBannedError],
      union: {
        description:
          "The result of `loginByPasskey`: a `Session` on success, or " +
          "`AccountBannedError` when the passkey is valid but the account " +
          "is permanently suspended (banned). The field itself is `null` " +
          "when passkey verification failed.",
      },
    },
    args: {
      sessionId: t.arg({
        type: "UUID",
        required: true,
        description: "Temporary session ID used for authentication options.",
      }),
      authenticationResponse: t.arg({
        type: "JSON",
        required: true,
        description: "WebAuthn authentication response from the client.",
      }),
      platform: t.arg.string({ required: false, defaultValue: "web" }),
    },
    async resolve(_, args, ctx) {
      const origins = resolvePasskeyOrigins(
        ctx.fedCtx.canonicalOrigin,
        (args.platform ?? "web") as PasskeyPlatform,
      );
      const rpId = new URL(ctx.fedCtx.canonicalOrigin).hostname;
      const result = await verifyAuthentication(
        ctx.db,
        ctx.kv,
        origins,
        rpId,
        args.sessionId as Uuid,
        args.authenticationResponse as AuthenticationResponseJSON,
      );
      if (result == null) return null;
      const { response, account } = result;
      if (!response.verified) return null;
      if (account.kind !== "personal") return null;
      // Banned accounts cannot log in by passkey either.
      const actor = await ctx.db.query.actorTable.findFirst({
        where: { accountId: account.id },
        columns: { id: true, suspended: true, suspendedUntil: true },
      });
      if (actor != null && isActorBanned(actor)) {
        throw new AccountBannedError(actor.suspended!);
      }

      const remoteAddr = ctx.connectionInfo?.remoteAddr;
      return await createSession(ctx.kv, {
        accountId: account.id,
        authenticationMethod: "passkey",
        ipAddress:
          remoteAddr?.transport === "tcp" ? remoteAddr.hostname : undefined,
        userAgent: ctx.request.headers.get("User-Agent"),
      });
    },
  }),
}));

const LOCALES_DIR = join(import.meta.dirname!, "locales");

async function getEmailTemplate(
  locale: Intl.Locale,
): Promise<{ subject: string; content: string }> {
  const availableLocales: Record<string, string> = {};
  const files = await readdir(LOCALES_DIR, { withFileTypes: true });
  for (const file of files) {
    if (!file.isFile()) continue;
    const match = file.name.match(/^(.+)\.json$/);
    if (match == null) continue;
    const localeName = match[1];
    availableLocales[localeName] = join(LOCALES_DIR, file.name);
  }
  const selectedLocale =
    negotiateLocale(locale, Object.keys(availableLocales)) ??
    new Intl.Locale("en");
  const path = availableLocales[selectedLocale.baseName];
  const json = await readTextFile(path);
  const data = JSON.parse(json);
  return {
    subject: data.login.emailSubject,
    content: data.login.emailContent,
  };
}

async function getEmailMessage({
  from,
  locale,
  to,
  verifyUrlTemplate,
  token,
}: {
  from: string;
  locale: Intl.Locale;
  to: string;
  verifyUrlTemplate: string;
  token: SigninToken;
}): Promise<Message> {
  const verifyUrl = parseTemplate(verifyUrlTemplate).expand({
    token: token.token,
    code: token.code,
  });
  const expiration = EXPIRATION.toLocaleString(locale.baseName, {
    // @ts-ignore: DurationFormatOptions, not DateTimeFormatOptions
    style: "long",
  });
  const template = await getEmailTemplate(locale);
  const textContent = template.content.replaceAll(
    /\{\{(verifyUrl|code|expiration)\}\}/g,
    (m) => {
      return m === "{{verifyUrl}}"
        ? verifyUrl
        : m === "{{code}}"
          ? token.code
          : expiration;
    },
  );
  return createMessage({
    from,
    to,
    subject: template.subject,
    content: {
      text: textContent,
      html: (() => {
        const parsed = URL.canParse(verifyUrl) ? new URL(verifyUrl) : null;
        if (
          parsed == null ||
          !["https:", "http:", "hackerspub:"].includes(parsed.protocol)
        ) {
          throw createGraphQLError(
            `Unsupported verify URL scheme: ${verifyUrl}.`,
            { extensions: { code: "BAD_USER_INPUT" } },
          );
        }
        const safeVerifyUrl = parsed.toString();
        const escapedText = escape(textContent);
        const escapedUrl = escape(safeVerifyUrl);
        return escapedText
          .replaceAll(escapedUrl, `<a href="${escapedUrl}">${escapedUrl}</a>`)
          .replaceAll("\n", "<br>\n");
      })(),
    },
  });
}
