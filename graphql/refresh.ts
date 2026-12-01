import { type DocumentLoader, getDocumentLoader } from "@fedify/fedify";
import { isActor } from "@fedify/vocab";
import { persistActor } from "@hackerspub/models/actor";
import { isPostObject } from "@hackerspub/models/post/core";
import {
  PERSIST_POST_OVERALL_BUDGET_MS,
  persistPost,
  REMOTE_FETCH_TIMEOUT_MS,
  withDocumentLoaderTimeout,
} from "@hackerspub/models/post/remote";
import { validateUuid, type Uuid } from "@hackerspub/models/uuid";
import { getLogger, withContext } from "@logtape/logtape";
import { Account } from "./account.ts";
import { Actor } from "./actor.ts";
import { builder } from "./builder.ts";
import { InvalidInputError, NotAuthorizedError } from "./error.ts";
import { getLookupPostVisibilityFilter } from "./lookup.ts";
import metadata from "./package.json" with { type: "json" };
import { Post } from "./post.ts";
import { NotAuthenticatedError } from "./session.ts";

const logger = getLogger(["hackerspub", "graphql", "refresh"]);

function refreshLogTarget(uri: string): string | null {
  const normalized = uri.trim();
  if (/^@?[^@\s/:?#]+@[^@\s/?#]+$/u.test(normalized)) return normalized;
  if (!URL.canParse(normalized)) return null;
  const target = new URL(normalized);
  if (
    !["http:", "https:", "acct:", "ap:", "ap+ef61:"].includes(target.protocol)
  ) {
    return null;
  }
  target.username = "";
  target.password = "";
  target.search = "";
  target.hash = "";
  return target.href;
}

interface RefreshRemoteObjectResult {
  actorId: Uuid | null;
  postId: Uuid | null;
}

builder.relayMutationField(
  "refreshRemoteObject",
  {
    description:
      "Force a re-fetch of a remote actor or post from its origin server and " +
      "overwrite the cached copy, for when the local copy is stale or broken " +
      "(a renamed profile, an edited post, a missing avatar). Requires a " +
      "moderator account. The fetched object only: it does not pull the " +
      "actor's outbox or the post's reply tree.",
    inputFields: (t) => ({
      fetchAsAccountId: t.globalID({
        for: Account,
        required: false,
        description:
          "A local `Account.id` to sign the target and required ActivityPub " +
          "dependencies. Omit or pass `null` for an unsigned refetch. " +
          "The calling moderator retains their own local permissions.",
      }),
      uri: t.string({
        required: true,
        description:
          "The object to refresh, given as its ActivityPub IRI, an HTTP URL, " +
          "or a `@user@host` handle. Resolved via the same federation lookup " +
          "as `searchObject`. Must point to a remote object: refreshing a " +
          "local actor or post raises `InvalidInputError`.",
      }),
    }),
  },
  {
    description:
      "Re-fetch a remote actor or post and overwrite its cached row. " +
      "Moderator-only; raises `NotAuthenticatedError` for guests, " +
      "`NotAuthorizedError` for non-moderators, and `InvalidInputError` when " +
      "the URI cannot be resolved, resolves to neither an actor nor a post, " +
      "points at a local object, or the selected account cannot sign. " +
      "Uses an unsigned origin request when `fetchAsAccountId` is omitted or `null`.",
    errors: {
      types: [NotAuthenticatedError, NotAuthorizedError, InvalidInputError],
      union: {
        description:
          "Result of refreshing a remote object: the refreshed actor or post " +
          "when visible on success, or a typed error.",
      },
    },
    async resolve(_root, args, ctx): Promise<RefreshRemoteObjectResult> {
      if (ctx.session == null) throw new NotAuthenticatedError();
      if (!ctx.account?.moderator) throw new NotAuthorizedError();
      const moderator = ctx.account;
      const uri = args.input.uri.trim();
      const fetchAs = args.input.fetchAsAccountId?.id ?? null;
      const requestedAccountId =
        fetchAs != null && validateUuid(fetchAs) ? fetchAs : null;
      let signingAccountId: Uuid | null = null;
      let outcome = "failed";
      try {
        const result = await withContext({ remoteRefresh: true }, async () => {
          const signal = AbortSignal.any([
            ctx.request.signal,
            AbortSignal.timeout(PERSIST_POST_OVERALL_BUDGET_MS),
          ]);
          let loader: DocumentLoader | null;
          if (fetchAs == null) {
            loader = getDocumentLoader({
              userAgent: {
                software: `HackersPub/${metadata.version}`,
                url: ctx.fedCtx.canonicalOrigin,
              },
            });
          } else {
            const account =
              requestedAccountId == null
                ? null
                : await ctx.db.query.accountTable.findFirst({
                    columns: { id: true },
                    where: { id: requestedAccountId },
                  });
            if (account == null)
              throw new InvalidInputError("fetchAsAccountId");
            loader =
              (await ctx.fedCtx
                .getSignedRefreshDocumentLoader?.(account.id)
                .catch(() => null)) ?? null;
            if (loader == null) throw new InvalidInputError("fetchAsAccountId");
            signingAccountId = account.id;
          }
          const documentLoader = withDocumentLoaderTimeout(
            loader,
            REMOTE_FETCH_TIMEOUT_MS,
            signal,
          );
          const options = {
            contextLoader: ctx.fedCtx.contextLoader,
            documentLoader,
          };
          const object = await ctx.fedCtx
            .lookupObject(uri, {
              ...options,
              signal,
            })
            .catch(() => null);
          signal.throwIfAborted();
          if (
            object?.id == null ||
            object.id.origin === new URL(ctx.fedCtx.canonicalOrigin).origin
          ) {
            throw new InvalidInputError("uri");
          }
          if (isActor(object)) {
            const persisted = await persistActor(ctx.fedCtx, object, {
              ...options,
              collectionDocumentLoader: withDocumentLoaderTimeout(
                ctx.fedCtx.documentLoader,
                REMOTE_FETCH_TIMEOUT_MS,
                signal,
              ),
              featured: signingAccountId === moderator.id,
              outbox: false,
            });
            signal.throwIfAborted();
            if (persisted != null)
              return { actorId: persisted.id, postId: null };
          } else if (isPostObject(object)) {
            const persisted = await persistPost(ctx.fedCtx, object, {
              ...options,
              lookupRecovery: true,
              moderatorRefresh: true,
              signal,
            });
            signal.throwIfAborted();
            if (persisted != null)
              return { actorId: null, postId: persisted.id };
          }
          throw new InvalidInputError("uri");
        });
        outcome = "succeeded";
        return result;
      } catch (error) {
        if (error instanceof InvalidInputError)
          outcome =
            error.inputPath === "uri"
              ? "invalid_target"
              : "invalid_signing_account";
        throw error;
      } finally {
        logger.info(
          "Remote refresh by {moderatorId} finished with {outcome}",
          () => ({
            moderatorId: moderator.id,
            requestedAccountId,
            signingAccountId,
            target: refreshLogTarget(uri),
            outcome,
          }),
        );
      }
    },
  },
  {
    description:
      "Successful refresh. Both fields are `null` when the refreshed post " +
      "is hidden from the calling moderator.",
    outputFields: (t) => ({
      actor: t.drizzleField({
        type: Actor,
        nullable: true,
        description:
          "The refreshed remote actor, or `null` when the URI resolved to a " +
          "post.",
        async resolve(query, result, _args, ctx) {
          if (result.actorId == null) return null;
          return await ctx.db.query.actorTable.findFirst(
            query({ where: { id: result.actorId } }),
          );
        },
      }),
      post: t.drizzleField({
        type: Post,
        nullable: true,
        description:
          "The refreshed post if visible to the calling moderator, or `null` " +
          "for a hidden post or a refreshed actor.",
        async resolve(query, result, _args, ctx) {
          if (result.postId == null) return null;
          return await ctx.db.query.postTable.findFirst(
            query({
              where: {
                AND: [
                  { id: result.postId },
                  getLookupPostVisibilityFilter(ctx.account?.actor ?? null),
                ],
              },
            }),
          );
        },
      }),
    }),
  },
);
