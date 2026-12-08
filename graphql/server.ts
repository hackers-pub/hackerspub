import type {
  Account,
  AccountEmail,
  AccountLink,
  Actor,
  Medium,
} from "@hackerspub/models/schema";
import { isActorBanned } from "@hackerspub/models/moderation";
import { ensureSuspensionEndingNotification } from "@hackerspub/models/moderation-notification";
import { endSessionAndDeletePushTargets } from "@hackerspub/models/push-session";
import { getSession, sessionMatchesAccount } from "@hackerspub/models/session";
import { type Uuid, validateUuid } from "@hackerspub/models/uuid";
import { getLogger } from "@logtape/logtape";
import * as Sentry from "@sentry/node";
import { getCookies } from "@std/http/cookie";
import { execute } from "graphql";
import {
  createYoga,
  type Plugin as EnvelopPlugin,
  type YogaServerInstance,
} from "graphql-yoga";
import process from "node:process";
import { createMemoryAnonymousReadStore } from "@hackerspub/runtime/anonymous-read-admission";
import { loadAnonymousReadConfig } from "@hackerspub/runtime/config";
import {
  AnonymousReadController,
  useAnonymousReadAdmission,
} from "./anonymous-reads.ts";
import { isCheapGuestQuery } from "./anonymous-read-policy.ts";
import type { ServerContext, UserContext } from "./builder.ts";
import { schema as graphqlSchema } from "./mod.ts";
import { useQuerySnapshotTransaction } from "./query-tx-plugin.ts";
import { instrumentRequestWorkExecution } from "./request-work.ts";
import { useSentry } from "./sentry-plugin.ts";

const sentryEnabled = Boolean(process.env.SENTRY_DSN);
const logger = getLogger(["hackerspub", "graphql", "server"]);

/**
 * Ends a session that can no longer authenticate, with its APNs targets.  The
 * request is already treated as a guest, so a failure is only logged: the
 * session and its targets are then both kept, and the next request carrying
 * the session retries the invalidation (the periodic prune sweep also removes
 * the targets).
 */
async function invalidateSession(
  db: ServerContext["db"],
  kv: ServerContext["kv"],
  session: { readonly id: Uuid; readonly accountId: Uuid },
): Promise<void> {
  try {
    await endSessionAndDeletePushTargets(db, kv, session);
  } catch (error) {
    logger.error(
      "Failed to invalidate a session of account {accountId} and its push " +
        "notification targets; it will be retried on its next use: {error}",
      // The session ID is a bearer credential, so it is not logged.  Errors
      // from queries binding it are redacted by the models.
      { accountId: session.accountId, error },
    );
  }
}

export function createYogaServer(
  admission = new AnonymousReadController(
    createMemoryAnonymousReadStore(8),
    loadAnonymousReadConfig({}),
  ),
): YogaServerInstance<ServerContext, UserContext> {
  return createYoga({
    schema: graphqlSchema,
    context: async (ctx) => {
      const { request: req, db, kv } = ctx;
      let sessionId: Uuid | undefined = undefined;
      const authorization = req.headers.get("Authorization");
      if (authorization && authorization.startsWith("Bearer ")) {
        const uuid = authorization.slice(7).trim();
        if (validateUuid(uuid)) sessionId = uuid;
      }
      if (sessionId == null) {
        const cookies = getCookies(req.headers);
        if (validateUuid(cookies.session)) sessionId = cookies.session;
      }

      const authenticate = async () => {
        let session =
          sessionId == null ? undefined : await getSession(kv, sessionId);
        let account:
          | (Account & {
              actor: Actor;
              avatarMedium: Medium | null;
              emails: AccountEmail[];
              links: AccountLink[];
            })
          | undefined;

        if (session != null) {
          account = await db.query.accountTable.findFirst({
            where: { id: session.accountId },
            with: {
              actor: true,
              avatarMedium: true,
              emails: true,
              links: true,
            },
          });
          if (account == null) session = undefined;
          else if (account.kind !== "personal") {
            // Organization accounts are controlled through personal member
            // accounts. Any stale direct session must be invalidated.
            await invalidateSession(db, kv, session);
            session = undefined;
            account = undefined;
          } else if (
            !sessionMatchesAccount(session, account) ||
            isActorBanned(account.actor)
          ) {
            // A ban invalidates existing sessions, not just new logins.
            await invalidateSession(db, kv, session);
            session = undefined;
            account = undefined;
          } else if (
            account.actor.suspended != null &&
            account.actor.suspendedUntil != null
          ) {
            // Suspension expiry is lazy, so nothing fires near the end of a
            // temporary suspension; create the suspension_ending
            // notification when the suspended user visits during the final
            // window (deduplicated by a partial unique index).
            await ensureSuspensionEndingNotification(db, account).catch(
              () => {},
            );
          }
        }

        return { session, account };
      };
      // Requests without a usable credential perform no authentication I/O.
      // Forged credentials cannot occupy the independent cheap guest lane.
      const { session, account } =
        sessionId == null
          ? { session: undefined, account: undefined }
          : await admission.authenticate(authenticate);
      // HTTP drain can disconnect a request while authentication is pending.
      // Do not start its execution after authentication unblocks shutdown.
      req.signal.throwIfAborted();

      // Tag the per-request Sentry isolation scope with the signed-in user.
      // The preloaded Node HTTP integration creates a request isolation
      // scope. Explicitly clearing guests is still important: it prevents
      // stale identity if a custom adapter ever reuses a scope.
      if (sentryEnabled) {
        const verifiedEmail = account?.emails.find(
          (e) => e.verified != null,
        )?.email;
        Sentry.setUser(
          account == null
            ? null
            : {
                id: account.id,
                username: account.username,
                ...(verifiedEmail == null ? {} : { email: verifiedEmail }),
              },
        );
      }

      return {
        session,
        account,
        ...ctx,
      };
    },
    plugins: [
      // graphql@canary-pr-4364 (which we pin for the onError execution
      // argument used by the NO_PROPAGATE plugin below) adds two things to
      // schema introspection that do not exist in any stable graphql release:
      //
      //  • __ErrorBehavior — an enum type exposed in the flat `types` list
      //  • defaultErrorBehavior — a field on the built-in __Schema type
      //
      // GraphiQL bundles a stable graphql release. When it receives the
      // introspection response it calls buildClientSchema, which validates
      // every type name. The stable library does not recognise __ErrorBehavior
      // and throws "Name must not begin with '__'" for it, crashing the entire
      // GraphiQL UI before any query can be written.
      //
      // This plugin intercepts introspection responses and removes both
      // additions before they reach the client. It is safe to do so because:
      //  • __ErrorBehavior is an implementation detail of the canary build; no
      //    part of the application schema refers to it as a user-visible type.
      //  • The actual NO_PROPAGATE/PROPAGATE behaviour is wired at execution
      //    time via the onError argument — not via schema introspection — so
      //    stripping it from the introspection payload has no runtime effect.
      {
        onExecute: () => ({
          onExecuteDone: ({ result, setResult }: any) => {
            // Subscriptions return an AsyncIterableIterator; introspection
            // queries never do, so we can skip the streaming case entirely.
            if (Symbol.asyncIterator in result) return;

            const schemaPayload = result.data?.__schema as
              | Record<string, unknown>
              | null
              | undefined;
            if (schemaPayload == null) return; // not an introspection response

            let types = schemaPayload.types as
              | Array<Record<string, unknown>>
              | undefined;
            if (!Array.isArray(types)) return;

            // 1. Remove __ErrorBehavior from the flat type registry. Without
            //    this step buildClientSchema would encounter the type name and
            //    throw immediately.
            types = types.filter((t) => t.name !== "__ErrorBehavior");

            // 2. Remove defaultErrorBehavior from __Schema's own field list.
            //    Even after step 1 the field entry still references
            //    __ErrorBehavior as its return type; buildClientSchema would
            //    try to resolve that type reference and fail because the type
            //    is no longer in the registry.
            types = types.map((t) => {
              if (t.name !== "__Schema") return t;
              const fields = t.fields as
                | Array<Record<string, unknown>>
                | undefined;
              if (!Array.isArray(fields)) return t;
              return {
                ...t,
                fields: fields.filter((f) => f.name !== "defaultErrorBehavior"),
              };
            });

            // 3. Remove the @behavior directive from the directives list.
            //    The canary build adds @behavior (locations: [SCHEMA]) with a
            //    single argument `onError: __ErrorBehavior!`. Even though we
            //    removed __ErrorBehavior from the types list above, @behavior's
            //    argument still carries a type reference to it; buildClientSchema
            //    would try to resolve that reference and fail with "unknown type:
            //    __ErrorBehavior".
            const directives = schemaPayload.directives as
              | Array<Record<string, unknown>>
              | undefined;
            const filteredDirectives = Array.isArray(directives)
              ? directives.filter((d) => d.name !== "behavior")
              : directives;

            setResult({
              ...result,
              data: {
                ...result.data,
                __schema: {
                  ...schemaPayload,
                  types,
                  ...(filteredDirectives !== directives
                    ? { directives: filteredDirectives }
                    : {}),
                },
              },
            });
          },
        }),
      } as EnvelopPlugin,
      {
        onExecute: ({ setExecuteFn, context }) => {
          const noPropagate =
            new URL(context.request.url).searchParams.get("no-propagate") ===
              "true" ||
            context.request.headers.get("x-no-propagate") === "true";
          setExecuteFn((args) =>
            execute(
              instrumentRequestWorkExecution({
                ...args,
                onError: noPropagate ? "NO_PROPAGATE" : "PROPAGATE",
              }),
            ),
          );
        },
      } as EnvelopPlugin,
      // Wrap query operations in a REPEATABLE READ transaction so Pothos
      // drizzle's re-fetches see the same snapshot the timeline resolvers
      // used.  Must come after the NO_PROPAGATE wrapper above so the
      // transaction layers on top of the configured executeFn.
      useQuerySnapshotTransaction({
        shouldSkip: (args, context) =>
          isCheapGuestQuery(args.document, args.operationName, context),
      }),
      // Own the complete snapshot/retry/after-commit lifetime, and reject
      // excess guest work before a transaction or resolver can start.
      useAnonymousReadAdmission(admission),
      // Capture unhandled resolver and execution-wrapper exceptions in Sentry.
      // The latter include snapshot transaction failures. Yoga otherwise
      // catches throws and folds them into the response `errors[]`, so
      // they never bubble up to the HTTP boundary where the SDK's default
      // integrations would see them. Pothos's ErrorsPlugin-handled errors
      // (declared `errors.types`) are already converted to result unions
      // before this point, so they don't show up as `errors[]` either.
      // The plugin's `isOriginalGraphQLError` check skips
      // intentionally-thrown GraphQLErrors (validation, not-found, …) and
      // only reports errors whose `originalError` is a real exception.
      // Pothos authorization and input validation failures are also excluded.
      ...(sentryEnabled ? [useSentry()] : []),
    ],
  });
}
