import assert from "node:assert";
import test from "node:test";
import { FetchError, type DocumentLoader } from "@fedify/fedify";
import * as vocab from "@fedify/vocab";
import type { Transaction } from "@hackerspub/models/db";
import {
  accountTable,
  pollOptionTable,
  pollTable,
  pollVoteTable,
  postTable,
} from "@hackerspub/models/schema";
import { encodeGlobalID } from "@pothos/plugin-relay";
import { eq } from "drizzle-orm";
import { execute, parse } from "graphql";
import { schema } from "./mod.ts";
import {
  type AuthenticatedAccount,
  createFedCtx,
  type FedCtxLookupObject,
  insertAccountWithActor,
  insertRemoteActor,
  insertRemotePost,
  makeGuestContext,
  makeUserContext,
  toPlainJson,
  withRollback,
} from "../test/postgres.ts";

async function makeModerator(
  tx: Transaction,
  values: { username: string; name: string; email: string },
): Promise<AuthenticatedAccount> {
  const { account } = await insertAccountWithActor(tx, values);
  await tx
    .update(accountTable)
    .set({ moderator: true })
    .where(eq(accountTable.id, account.id));
  return { ...account, moderator: true };
}

const refreshMutation = parse(`
  mutation Refresh($uri: String!, $fetchAsAccountId: ID) {
    refreshRemoteObject(input: { uri: $uri, fetchAsAccountId: $fetchAsAccountId }) {
      __typename
      ... on RefreshRemoteObjectPayload {
        actor { uuid }
        post { uuid }
      }
      ... on NotAuthenticatedError { notAuthenticated }
      ... on NotAuthorizedError { notAuthorized }
      ... on InvalidInputError { inputPath }
    }
  }
`);

function refreshTypename(data: unknown): string {
  return (data as { refreshRemoteObject: { __typename: string } })
    .refreshRemoteObject.__typename;
}

test("refreshRemoteObject rejects guests with NotAuthenticatedError", async () => {
  await withRollback(async (tx) => {
    const lookupCalls: string[] = [];
    const recordingLookup: FedCtxLookupObject = (uri) => {
      lookupCalls.push(uri.toString());
      return Promise.resolve(null);
    };
    const fedCtx = createFedCtx(tx, { lookupObject: recordingLookup });

    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: { uri: "https://remote.example/users/whoever" },
      contextValue: makeGuestContext(tx, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.equal(refreshTypename(result.data), "NotAuthenticatedError");
    // Auth is checked before any outbound federation lookup.
    assert.deepEqual(lookupCalls, []);
  });
});

test("refreshRemoteObject rejects non-moderators with NotAuthorizedError", async () => {
  await withRollback(async (tx) => {
    const lookupCalls: string[] = [];
    const recordingLookup: FedCtxLookupObject = (uri) => {
      lookupCalls.push(uri.toString());
      return Promise.resolve(null);
    };
    const fedCtx = createFedCtx(tx, { lookupObject: recordingLookup });
    const { account } = await insertAccountWithActor(tx, {
      username: "refreshplain",
      name: "Refresh Plain",
      email: "refreshplain@example.com",
    });

    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: { uri: "https://remote.example/users/whoever" },
      contextValue: makeUserContext(tx, account, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.equal(refreshTypename(result.data), "NotAuthorizedError");
    assert.deepEqual(lookupCalls, []);
  });
});

test("refreshRemoteObject re-persists a remote actor for a moderator", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "refreshactormod",
      name: "Refresh Actor Mod",
      email: "refreshactormod@example.com",
    });
    const remote = await insertRemoteActor(tx, {
      username: "staleactor",
      name: "Stale Name",
      host: "remote.example",
      iri: "https://remote.example/users/staleactor",
    });

    const fedCtx = createFedCtx(tx, {
      lookupObject: (uri) => {
        assert.equal(uri.toString(), remote.iri);
        return Promise.resolve(
          new vocab.Person({
            id: new URL(remote.iri),
            preferredUsername: "staleactor",
            name: "Fresh Name",
            inbox: new URL(`${remote.iri}/inbox`),
            endpoints: new vocab.Endpoints({
              sharedInbox: new URL("https://remote.example/inbox"),
            }),
            url: new URL("https://remote.example/@staleactor"),
          }),
        );
      },
    });

    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: { uri: remote.iri },
      contextValue: makeUserContext(tx, moderator, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    const payload = (
      toPlainJson(result.data) as {
        refreshRemoteObject: {
          __typename: string;
          actor: { uuid: string } | null;
          post: { uuid: string } | null;
        };
      }
    ).refreshRemoteObject;
    assert.equal(payload.__typename, "RefreshRemoteObjectPayload");
    assert.equal(payload.post, null);
    assert.equal(payload.actor?.uuid, remote.id);

    const reloaded = await tx.query.actorTable.findFirst({
      where: { id: remote.id },
    });
    assert.equal(reloaded?.name, "Fresh Name");
  });
});

test("refreshRemoteObject re-persists a remote post for a moderator", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "refreshpostmod",
      name: "Refresh Post Mod",
      email: "refreshpostmod@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "postauthor",
      name: "Post Author",
      host: "remote.example",
      iri: "https://remote.example/users/postauthor",
    });
    const post = await insertRemotePost(tx, {
      actorId: author.id,
      contentHtml: "<p>Old content</p>",
    });

    const fedCtx = createFedCtx(tx, {
      lookupObject: (uri) => {
        assert.equal(uri.toString(), post.iri);
        return Promise.resolve(
          new vocab.Note({
            id: new URL(post.iri),
            attribution: new URL(author.iri),
            to: vocab.PUBLIC_COLLECTION,
            content: "New content",
          }),
        );
      },
    });

    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: { uri: post.iri },
      contextValue: makeUserContext(tx, moderator, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    const payload = (
      toPlainJson(result.data) as {
        refreshRemoteObject: {
          __typename: string;
          actor: { uuid: string } | null;
          post: { uuid: string } | null;
        };
      }
    ).refreshRemoteObject;
    assert.equal(payload.__typename, "RefreshRemoteObjectPayload");
    assert.equal(payload.actor, null);
    assert.equal(payload.post?.uuid, post.id);

    const reloaded = await tx.query.postTable.findFirst({
      where: { id: post.id },
    });
    assert.ok(reloaded?.contentHtml.includes("New content"));
    assert.ok(!reloaded?.contentHtml.includes("Old content"));
  });
});

test("refreshRemoteObject returns InvalidInputError when the lookup fails", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "refreshfailmod",
      name: "Refresh Fail Mod",
      email: "refreshfailmod@example.com",
    });
    const fedCtx = createFedCtx(tx, {
      lookupObject: () => Promise.reject(new Error("lookup failed")),
    });

    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: { uri: "https://remote.example/users/gone" },
      contextValue: makeUserContext(tx, moderator, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.equal(refreshTypename(result.data), "InvalidInputError");
  });
});

test("refreshRemoteObject returns InvalidInputError for non-actor, non-post objects", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "refreshothermod",
      name: "Refresh Other Mod",
      email: "refreshothermod@example.com",
    });
    const fedCtx = createFedCtx(tx, {
      lookupObject: () =>
        Promise.resolve(
          new vocab.Collection({
            id: new URL("https://remote.example/collections/featured"),
          }),
        ),
    });

    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: {
        uri: "https://remote.example/collections/featured",
      },
      contextValue: makeUserContext(tx, moderator, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.equal(refreshTypename(result.data), "InvalidInputError");
  });
});

test("refreshRemoteObject refuses to refresh a local object", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "refreshlocalmod",
      name: "Refresh Local Mod",
      email: "refreshlocalmod@example.com",
    });
    const local = await insertAccountWithActor(tx, {
      username: "refreshlocaltarget",
      name: "Refresh Local Target",
      email: "refreshlocaltarget@example.com",
    });

    const fedCtx = createFedCtx(tx, {
      lookupObject: (uri) => {
        assert.equal(uri.toString(), local.actor.iri);
        return Promise.resolve(
          new vocab.Person({
            id: new URL(local.actor.iri),
            preferredUsername: local.account.username,
            inbox: new URL(`${local.actor.iri}/inbox`),
          }),
        );
      },
    });

    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: { uri: local.actor.iri },
      contextValue: makeUserContext(tx, moderator, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.equal(refreshTypename(result.data), "InvalidInputError");
  });
});

test("signed refresh recovers an unavailable-parent reply without exposing it to the moderator", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "recovermod",
      name: "Recover Moderator",
      email: "recovermod@example.com",
    });
    const recipient = await insertAccountWithActor(tx, {
      username: "recoverrecipient",
      name: "Recover Recipient",
      email: "recoverrecipient@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "replyauthor",
      name: "Reply Author",
      host: "remote.example",
      iri: "https://remote.example/users/replyauthor",
    });
    const parent = "https://third.example/posts/parent";
    const target = "https://remote.example/posts/private-reply";
    const mentionedOnly = "https://remote.example/posts/private-mention";
    const requests: string[] = [];
    const signer = async (url: string) => {
      requests.push(url);
      if (url === parent) throw new FetchError(url, "404 Not Found");
      assert.ok(url === target || url === mentionedOnly);
      const note = new vocab.Note({
        id: new URL(url),
        attribution: new URL(author.iri),
        replyTarget: url === target ? new URL(parent) : undefined,
        to: new URL(recipient.actor.iri),
        tags:
          url === mentionedOnly
            ? [new vocab.Mention({ href: new URL(moderator.actor.iri) })]
            : [],
        content: url === target ? "Private reply" : "Private mention fixture",
      });
      return {
        document: await note.toJsonLd(),
        documentUrl: url,
        contextUrl: null,
      };
    };
    const signingAccounts: string[] = [];
    const fedCtx = createFedCtx(tx, {
      lookupObject: async (uri, options) => {
        const loader = options?.documentLoader;
        assert.ok(loader != null);
        const response = await loader(uri.toString());
        return await vocab.Note.fromJsonLd(response.document, {
          documentLoader: loader,
        });
      },
    });
    fedCtx.getSignedRefreshDocumentLoader = (id) => {
      signingAccounts.push(id);
      return Promise.resolve(id === recipient.account.id ? signer : null);
    };
    const moderatorContext = makeUserContext(tx, moderator, { fedCtx });
    const refresh = (fetchAsAccountId: string, uri = target) =>
      execute({
        schema,
        document: refreshMutation,
        variableValues: { uri, fetchAsAccountId },
        contextValue: moderatorContext,
        onError: "NO_PROPAGATE",
      });

    const unavailableAccount = encodeGlobalID("Account", moderator.id);
    const rejected = await refresh(unavailableAccount);
    assert.deepEqual(toPlainJson(rejected.data), {
      refreshRemoteObject: {
        __typename: "InvalidInputError",
        inputPath: "fetchAsAccountId",
      },
    });
    assert.deepEqual(requests, []);

    const signingId = encodeGlobalID("Account", recipient.account.id);
    for (let i = 0; i < 2; i++) {
      const result = await refresh(signingId);
      assert.equal(result.errors, undefined);
      assert.deepEqual(toPlainJson(result.data), {
        refreshRemoteObject: {
          __typename: "RefreshRemoteObjectPayload",
          actor: null,
          post: null,
        },
      });
    }
    assert.deepEqual(signingAccounts, [
      moderator.id,
      recipient.account.id,
      recipient.account.id,
    ]);
    assert.deepEqual(requests, [target, parent, target, parent]);

    const stored = await tx.query.postTable.findMany({
      where: { iri: target },
      with: { mentions: true },
    });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].replyTargetIri, parent);
    assert.equal(stored[0].replyTargetId, null);
    assert.equal(stored[0].visibility, "direct");
    assert.deepEqual(
      stored[0].mentions.map(({ actorId }) => actorId),
      [recipient.actor.id],
    );

    const lookup = parse(`
      query LookupRecoveredReply($url: String!) {
        postByUrl(url: $url) { id reply replyTarget { id } }
        searchObject(query: $url) {
          ... on SearchedObject { url }
        }
      }
    `);
    const lookupAs = (account: AuthenticatedAccount, url = target) =>
      execute({
        schema,
        document: lookup,
        variableValues: { url },
        contextValue: makeUserContext(tx, account, { fedCtx }),
        onError: "NO_PROPAGATE",
      });
    assert.deepEqual(toPlainJson((await lookupAs(moderator)).data), {
      postByUrl: null,
      searchObject: null,
    });
    const visible = await lookupAs(recipient.account);
    assert.equal(visible.errors, undefined);
    assert.deepEqual(toPlainJson(visible.data), {
      postByUrl: {
        id: encodeGlobalID("Note", stored[0].id),
        reply: true,
        replyTarget: null,
      },
      searchObject: { url: `/${author.handle}/${stored[0].id}` },
    });

    const mentionedRefresh = await refresh(signingId, mentionedOnly);
    assert.equal(mentionedRefresh.errors, undefined);
    assert.deepEqual(toPlainJson(mentionedRefresh.data), {
      refreshRemoteObject: {
        __typename: "RefreshRemoteObjectPayload",
        actor: null,
        post: null,
      },
    });
    const mentionedPost = await tx.query.postTable.findFirst({
      where: { iri: mentionedOnly },
      with: { mentions: true },
    });
    assert.ok(mentionedPost);
    assert.equal(mentionedPost.visibility, "none");
    assert.ok(
      mentionedPost.mentions.some(
        ({ actorId }) => actorId === moderator.actor.id,
      ),
    );
    assert.deepEqual(
      toPlainJson((await lookupAs(moderator, mentionedOnly)).data),
      { postByUrl: null, searchObject: null },
    );
    const fullText = await execute({
      schema,
      document: parse(`{
        searchPost(query: "Private mention fixture") {
          edges { node { id } }
        }
      }`),
      contextValue: moderatorContext,
      onError: "NO_PROPAGATE",
    });
    assert.equal(fullText.errors, undefined);
    assert.deepEqual(toPlainJson(fullText.data), {
      searchPost: { edges: [] },
    });
  });
});

test("the recipient can recover a direct reply from either URL lookup", async () => {
  await withRollback(async (tx) => {
    const recipient = await insertAccountWithActor(tx, {
      username: "urlrecipient",
      name: "URL Recipient",
      email: "urlrecipient@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "urlauthor",
      name: "URL Author",
      host: "remote.example",
      iri: "https://remote.example/users/urlauthor",
    });
    const parent = "https://third.example/posts/unavailable";
    const loader: DocumentLoader = (url) => {
      assert.equal(url, parent);
      return Promise.reject(new FetchError(url, "404 Not Found"));
    };
    const fedCtx = createFedCtx(tx, {
      lookupObject: (uri) =>
        Promise.resolve(
          new vocab.Note({
            id: new URL(uri.toString()),
            attribution: new URL(author.iri),
            replyTarget: new URL(parent),
            cc: new URL(recipient.actor.iri),
            content: "Direct reply",
          }),
        ),
    });
    fedCtx.getDocumentLoader = (() =>
      loader) as typeof fedCtx.getDocumentLoader;
    fedCtx.afterCommit = [];

    for (const [path, query] of [
      ["post-lookup", "postByUrl(url: $url) { id }"],
      [
        "url-search",
        "searchObject(query: $url) { ... on SearchedObject { url } }",
      ],
    ]) {
      const uri = `https://remote.example/posts/${path}`;
      const result = await execute({
        schema,
        document: parse(`query Recover($url: String!) { ${query} }`),
        variableValues: { url: uri },
        contextValue: makeUserContext(tx, recipient.account, { fedCtx }),
        onError: "NO_PROPAGATE",
      });
      assert.equal(result.errors, undefined);
      assert.ok(Object.values(result.data ?? {})[0] != null);
      const saved = await tx.query.postTable.findFirst({ where: { iri: uri } });
      assert.equal(saved?.replyTargetIri, parent);
      assert.equal(saved?.replyTargetId, null);
    }
    assert.equal(fedCtx.afterCommit.length, 0);

    const cachedParent = await insertRemotePost(tx, { actorId: author.id });
    const publicUri = "https://remote.example/posts/public-url-search";
    const directUri = "https://remote.example/posts/direct-with-parent";
    fedCtx.lookupObject = (uri) => {
      const direct = uri.toString() === directUri;
      return Promise.resolve(
        new vocab.Note({
          id: new URL(uri),
          attribution: new URL(author.iri),
          to: direct ? new URL(recipient.actor.iri) : vocab.PUBLIC_COLLECTION,
          replyTarget: direct ? new URL(cachedParent.iri) : undefined,
          content: "Post from URL search",
        }),
      );
    };
    const search = parse(`query Search($url: String!) {
      searchObject(query: $url) { ... on SearchedObject { url } }
    }`);
    for (const url of [publicUri, directUri]) {
      const result = await execute({
        schema,
        document: search,
        variableValues: { url },
        contextValue: makeUserContext(tx, recipient.account, { fedCtx }),
        onError: "NO_PROPAGATE",
      });
      assert.equal(result.errors, undefined);
      assert.ok(result.data?.searchObject != null);
    }
    const linked = await tx.query.postTable.findFirst({
      where: { iri: directUri },
    });
    assert.equal(linked?.replyTargetId, cachedParent.id);
    assert.equal(fedCtx.afterCommit.length, 2);
  });
});

test("reply recovery distinguishes named replies, votes, and mismatched publishers", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "pollrecovermod",
      name: "Poll Recovery Moderator",
      email: "pollrecovermod@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "pollrecoverauthor",
      name: "Poll Recovery Author",
      host: "remote.example",
      iri: "https://remote.example/users/pollrecoverauthor",
    });
    const pollIri = "https://remote.example/posts/cached-poll";
    const remotePollIri = "https://remote.example/posts/remote-poll";
    const replyIri = "https://remote.example/posts/named-reply";
    const cachedVoteIri = "https://remote.example/posts/cached-vote";
    const remoteVoteIri = "https://remote.example/posts/remote-vote";
    const mismatchedIri = "https://third.example/posts/mismatched-reply";
    const unavailable = "https://remote.example/posts/unavailable";
    const option = "TypeScript";
    const fedCtx = createFedCtx(tx, {
      lookupObject: (uri) => {
        const target = uri.toString();
        const parent =
          target === mismatchedIri
            ? unavailable
            : target === remoteVoteIri
              ? remotePollIri
              : pollIri;
        return Promise.resolve(
          new vocab.Note({
            id: new URL(target),
            attribution: new URL(author.iri),
            replyTarget: new URL(parent),
            to: new URL(moderator.actor.iri),
            name: option,
            content: "A named reply or vote",
          }),
        );
      },
    });
    fedCtx.getSignedRefreshDocumentLoader = () =>
      Promise.resolve(async (uri) => {
        if (uri !== remotePollIri) throw new FetchError(uri, "404 Not Found");
        const poll = new vocab.Question({
          id: new URL(remotePollIri),
          attribution: new URL(author.iri),
          inclusiveOptions: [new vocab.Note({ name: option })],
        });
        return {
          document: await poll.toJsonLd(),
          documentUrl: uri,
          contextUrl: null,
        };
      });
    const contextValue = makeUserContext(tx, moderator, { fedCtx });
    const refresh = async (uri: string) => {
      const result = await execute({
        schema,
        document: refreshMutation,
        variableValues: {
          uri,
          fetchAsAccountId: encodeGlobalID("Account", moderator.id),
        },
        contextValue,
        onError: "NO_PROPAGATE",
      });
      assert.equal(result.errors, undefined);
      return refreshTypename(result.data);
    };
    const findPost = (iri: string) =>
      tx.query.postTable.findFirst({ where: { iri } });
    assert.equal(await refresh(mismatchedIri), "InvalidInputError");
    assert.equal(await findPost(mismatchedIri), undefined);
    assert.equal(await refresh(remoteVoteIri), "InvalidInputError");
    assert.equal(await findPost(remoteVoteIri), undefined);

    assert.equal(await refresh(replyIri), "RefreshRemoteObjectPayload");
    const reply = await findPost(replyIri);
    assert.ok(reply);
    assert.equal(reply.replyTargetIri, pollIri);
    assert.equal(reply.replyTargetId, null);

    const parent = await insertRemotePost(tx, { actorId: author.id });
    await tx
      .update(postTable)
      .set({ iri: pollIri, type: "Question" })
      .where(eq(postTable.id, parent.id));
    await tx.insert(pollTable).values({
      postId: parent.id,
      multiple: true,
      ends: new Date("2027-01-01T00:00:00Z"),
    });
    await tx.insert(pollOptionTable).values({
      postId: parent.id,
      index: 0,
      title: option,
    });
    assert.equal(await refresh(cachedVoteIri), "InvalidInputError");
    assert.equal(await findPost(cachedVoteIri), undefined);
    assert.deepEqual(
      await tx.query.pollVoteTable.findMany({
        where: { postId: parent.id },
      }),
      [],
    );

    assert.equal(await refresh(replyIri), "RefreshRemoteObjectPayload");
    const linked = await findPost(replyIri);
    assert.ok(linked);
    assert.equal(linked.id, reply.id);
    assert.equal(linked.replyTargetIri, pollIri);
    assert.equal(linked.replyTargetId, parent.id);
  });
});

test("poll refresh preserves votes on incomplete options and fetches tallies unsigned", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "refreshpollmod",
      name: "Refresh Poll Moderator",
      email: "refreshpollmod@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "refreshpollauthor",
      name: "Poll Author",
      host: "remote.example",
    });
    const post = await insertRemotePost(tx, { actorId: author.id });
    await tx
      .update(postTable)
      .set({ type: "Question" })
      .where(eq(postTable.id, post.id));
    const ends = new Date("2027-01-01T00:00:00Z");
    await tx
      .insert(pollTable)
      .values({ postId: post.id, multiple: true, ends, votersCount: 12 });
    const choices = ["First option", "Second option"];
    await tx
      .insert(pollOptionTable)
      .values(
        choices.map((title, index) => ({ postId: post.id, index, title })),
      );
    await tx.insert(pollVoteTable).values(
      choices.map((_, optionIndex) => ({
        postId: post.id,
        optionIndex,
        actorId: moderator.actor.id,
      })),
    );
    const linkedOption = new URL(post.iri + "/option");
    const tally = new URL(post.iri + "/votes");
    const signed: string[] = [];
    const unsigned: string[] = [];
    const fedCtx = Object.assign(
      createFedCtx(tx, {
        lookupObject: () =>
          Promise.resolve(
            new vocab.Question({
              id: new URL(post.iri),
              attribution: new URL(author.iri),
              to: vocab.PUBLIC_COLLECTION,
              content: "Pick an option",
              endTime: Temporal.Instant.from(ends.toISOString()),
              inclusiveOptions: [
                new vocab.Note({ name: choices[0] }),
                linkedOption,
              ],
            }),
          ),
      }),
      {
        documentLoader: (async (uri) => {
          unsigned.push(uri);
          return {
            document: await new vocab.Collection({
              id: tally,
              totalItems: 8,
            }).toJsonLd(),
            documentUrl: uri,
            contextUrl: null,
          };
        }) satisfies DocumentLoader,
      },
    );
    let option: vocab.Note | undefined;
    fedCtx.getSignedRefreshDocumentLoader = () =>
      Promise.resolve(async (uri) => {
        signed.push(uri);
        if (option == null)
          throw new FetchError(uri, "503 Service Unavailable");
        return {
          document: await option.toJsonLd(),
          documentUrl: uri,
          contextUrl: null,
        };
      });
    const refresh = async () => {
      const result = await execute({
        schema,
        document: refreshMutation,
        variableValues: {
          uri: post.iri,
          fetchAsAccountId: encodeGlobalID("Account", moderator.id),
        },
        contextValue: makeUserContext(tx, moderator, { fedCtx }),
        onError: "NO_PROPAGATE",
      });
      assert.equal(result.errors, undefined);
      assert.equal(refreshTypename(result.data), "RefreshRemoteObjectPayload");
    };
    await refresh();
    option = new vocab.Note({ id: linkedOption });
    await refresh();
    for (const name of ["", "  ", choices[0]]) {
      option = new vocab.Note({ id: linkedOption, name });
      await refresh();
    }
    option = new vocab.Note({
      id: new URL("https://other.example/posts/option"),
      name: choices[1],
    });
    await refresh();
    const cachedPoll = await tx.query.pollTable.findFirst({
      where: { postId: post.id },
    });
    assert.equal(cachedPoll?.votersCount, 12);
    option = new vocab.Note({
      id: linkedOption,
      name: choices[1],
      replies: tally,
    });
    await refresh();
    assert.deepEqual(
      signed,
      Array.from({ length: 7 }, () => linkedOption.href),
    );
    assert.deepEqual(unsigned, [tally.href]);
    const options = await tx.query.pollOptionTable.findMany({
      where: { postId: post.id },
      orderBy: { index: "asc" },
    });
    assert.deepEqual(
      options.map(({ title }) => title),
      choices,
    );
    assert.equal(options[1].votesCount, 8);
    const votes = await tx.query.pollVoteTable.findMany({
      where: { postId: post.id },
      orderBy: { optionIndex: "asc" },
    });
    assert.deepEqual(
      votes.map(({ optionIndex }) => optionIndex),
      [0, 1],
    );
  });
});

test("delegated refresh signs a new translator lookup and leaves their collections unsigned", async () => {
  await withRollback(async (tx) => {
    const moderator = await makeModerator(tx, {
      username: "refreshtranslatormod",
      name: "Refresh Translator Moderator",
      email: "refreshtranslatormod@example.com",
    });
    const signer = await insertAccountWithActor(tx, {
      username: "refreshtranslatorsigner",
      name: "Refresh Translator Signer",
      email: "refreshtranslatorsigner@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "refreshtranslatorauthor",
      name: "Article Author",
      host: "remote.example",
    });
    const articleIri = new URL("https://remote.example/articles/translated");
    const translatorIri = new URL("https://remote.example/users/translator");
    const followers = new URL(translatorIri.href + "/followers");
    const following = new URL(translatorIri.href + "/following");
    const featured = new URL(translatorIri.href + "/featured");
    const translator = new vocab.Person({
      id: translatorIri,
      preferredUsername: "translator",
      inbox: new URL(translatorIri.href + "/inbox"),
      followers,
      following,
      featured,
    });
    const signed: string[] = [];
    const unsigned: string[] = [];
    const fedCtx = Object.assign(
      createFedCtx(tx, {
        lookupObject: async (uri, options) => {
          if (uri.toString() === articleIri.href)
            return new vocab.Article({
              id: articleIri,
              attribution: new URL(author.iri),
              to: vocab.PUBLIC_COLLECTION,
              contents: [
                new vocab.LanguageString("Original article", "en"),
                new vocab.LanguageString("번역 기사", "ko"),
              ],
              translations: [
                new vocab.Translation({
                  language: new Intl.Locale("ko"),
                  original: articleIri,
                  translators: [translatorIri],
                }),
              ],
            });
          assert.equal(uri.toString(), translatorIri.href);
          assert.ok(options?.documentLoader);
          const response = await options.documentLoader(translatorIri.href);
          return await vocab.Person.fromJsonLd(response.document);
        },
      }),
      {
        documentLoader: (async (uri) => {
          unsigned.push(uri);
          return {
            document: await new vocab.Collection({
              id: new URL(uri),
              totalItems: 3,
            }).toJsonLd(),
            documentUrl: uri,
            contextUrl: null,
          };
        }) satisfies DocumentLoader,
      },
    );
    fedCtx.getSignedRefreshDocumentLoader = (id) => {
      assert.equal(id, signer.account.id);
      return Promise.resolve(async (uri) => {
        signed.push(uri);
        return {
          document: await translator.toJsonLd(),
          documentUrl: uri,
          contextUrl: null,
        };
      });
    };
    const result = await execute({
      schema,
      document: refreshMutation,
      variableValues: {
        uri: articleIri.href,
        fetchAsAccountId: encodeGlobalID("Account", signer.account.id),
      },
      contextValue: makeUserContext(tx, moderator, { fedCtx }),
      onError: "NO_PROPAGATE",
    });
    assert.equal(result.errors, undefined);
    assert.equal(refreshTypename(result.data), "RefreshRemoteObjectPayload");
    assert.deepEqual(signed, [translatorIri.href]);
    assert.deepEqual(unsigned.sort(), [followers.href, following.href].sort());
    const stored = await tx.query.actorTable.findFirst({
      where: { iri: translatorIri.href },
    });
    assert.ok(stored);
    assert.equal(stored.followersCount, 3);
    assert.equal(stored.followeesCount, 3);
  });
});
