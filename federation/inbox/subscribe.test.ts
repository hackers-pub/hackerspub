import assert from "node:assert";
import test from "node:test";
import type { InboxContext } from "@fedify/fedify";
import {
  Announce,
  Create,
  Hashtag,
  Mention,
  Note,
  PUBLIC_COLLECTION,
  Question,
  Tombstone,
  Update,
} from "@fedify/vocab";
import type { Add, Remove } from "@fedify/vocab";
import type { ContextData } from "@hackerspub/models/context";
import type { Transaction } from "@hackerspub/models/db";
import { getPostVisibilityFilter } from "@hackerspub/models/post/visibility";
import {
  hashtagFollowingTable,
  type NewPost,
  pollOptionTable,
  pollTable,
  postTable,
} from "@hackerspub/models/schema";
import { generateUuidV7 } from "@hackerspub/models/uuid";
import {
  createFedCtx,
  insertAccountWithActor,
  insertRemoteActor,
  insertRemotePost,
  withRollback,
} from "../../test/postgres.ts";
import {
  onPostCreated,
  onPostPinned,
  onPostShared,
  onPostUnpinned,
  onPostUpdated,
} from "./subscribe.ts";

async function insertQuestionPoll(
  tx: Transaction,
  values: {
    account: Awaited<ReturnType<typeof insertAccountWithActor>>["account"];
    optionTitles: string[];
    postId?: NewPost["id"];
    visibility?: NewPost["visibility"];
  },
) {
  const postId = values.postId ?? generateUuidV7();
  const published = new Date();
  await tx.insert(postTable).values({
    id: postId,
    iri: `http://localhost/objects/${postId}`,
    type: "Question",
    visibility: values.visibility ?? "public",
    actorId: values.account.actor.id,
    name: "Runtime choice",
    contentHtml: "<p>Which runtime?</p>",
    language: "en",
    tags: {},
    emojis: {},
    url: `http://localhost/@${values.account.username}/${postId}`,
    published,
    updated: published,
  } satisfies NewPost);
  await tx.insert(pollTable).values({
    postId,
    multiple: false,
    votersCount: 0,
    ends: new Date(published.getTime() + 24 * 60 * 60 * 1000),
  });
  await tx.insert(pollOptionTable).values(
    values.optionTitles.map((title, index) => ({
      postId,
      index,
      title,
      votesCount: 0,
    })),
  );
  return await tx.query.postTable.findFirst({ where: { id: postId } });
}

test("onPostPinned ignores tags.pub hashtag actors without fetching them", async () => {
  let actorFetches = 0;
  const add = {
    actorId: new URL("https://tags.pub/user/rust"),
    targetId: new URL("https://tags.pub/user/rust/collections/featured"),
    objectId: new URL("https://example.com/posts/1"),
    getActor() {
      actorFetches++;
      throw new Error("unexpected actor fetch");
    },
  } as unknown as Add;

  await onPostPinned({} as InboxContext<ContextData>, add);

  assert.equal(actorFetches, 0);
});

test("onPostUnpinned ignores tags.pub hashtag actors without fetching them", async () => {
  let actorFetches = 0;
  const remove = {
    actorId: new URL("https://tags.pub/user/rust"),
    targetId: new URL("https://tags.pub/user/rust/collections/featured"),
    objectId: new URL("https://example.com/posts/1"),
    getActor() {
      actorFetches++;
      throw new Error("unexpected actor fetch");
    },
  } as unknown as Remove;

  await onPostUnpinned({} as InboxContext<ContextData>, remove);

  assert.equal(actorFetches, 0);
});

test("onPostShared relays tags.pub announces without fetching the hashtag actor", async () => {
  await withRollback(async (tx) => {
    const author = await insertRemoteActor(tx, {
      username: "tagspubauthor",
      name: "Tags Pub Author",
      host: "remote.example",
      iri: "https://remote.example/users/tagspubauthor",
    });
    const follower = await insertAccountWithActor(tx, {
      username: "tagspubfollower",
      name: "Tags Pub Follower",
      email: "tagspubfollower@example.com",
    });
    await tx.insert(hashtagFollowingTable).values({
      accountId: follower.account.id,
      tag: "rust",
    });
    let actorFetches = 0;
    const note = new Note({
      id: new URL("https://remote.example/posts/rust"),
      attribution: new URL(author.iri),
      content: "Rust release notes",
      tags: [
        new Hashtag({
          name: "#rust",
          href: new URL("https://tags.pub/tags/rust"),
        }),
      ],
      to: PUBLIC_COLLECTION,
    });
    const announce = new Announce({
      id: new URL("https://tags.pub/activities/rust/1"),
      actor: new URL("https://tags.pub/user/rust"),
      object: note,
    });
    announce.getActor = (() => {
      actorFetches++;
      throw new Error("unexpected tags.pub actor fetch");
    }) as Announce["getActor"];

    await onPostShared(
      createFedCtx(tx) as unknown as InboxContext<ContextData>,
      announce,
    );

    assert.equal(actorFetches, 0);
    const posts = await tx.query.postTable.findMany({
      where: { iri: "https://remote.example/posts/rust" },
    });
    assert.equal(posts.length, 1);
    const shares = await tx.query.postTable.findMany({
      where: { sharedPostId: posts[0].id },
    });
    assert.equal(shares.length, 0);
    const timelineItem = await tx.query.timelineItemTable.findFirst({
      where: {
        accountId: follower.account.id,
        postId: posts[0].id,
      },
    });
    assert.ok(timelineItem != null);
    assert.equal(timelineItem.originalAuthorId, posts[0].actorId);
    assert.equal(timelineItem.lastSharerId, null);
  });
});

test("onPostCreated stores a remote poll vote", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "inboxpollauthor",
      name: "Inbox Poll Author",
      email: "inboxpollauthor@example.com",
    });
    const voter = await insertRemoteActor(tx, {
      username: "inboxpollvoter",
      name: "Inbox Poll Voter",
      host: "remote.example",
      iri: "https://remote.example/users/inboxpollvoter",
    });
    const post = await insertQuestionPoll(tx, {
      account: author.account,
      optionTitles: ["Deno", "Node.js"],
    });
    assert.ok(post != null);
    const create = new Create({
      id: new URL("https://remote.example/votes/1/activity"),
      actor: new URL(voter.iri),
      object: new Note({
        id: new URL("https://remote.example/votes/1"),
        attribution: new URL(voter.iri),
        name: "Node.js",
        replyTarget: new URL(post.iri),
      }),
    });

    await onPostCreated(
      createFedCtx(tx) as unknown as InboxContext<ContextData>,
      create,
    );

    const votes = await tx.query.pollVoteTable.findMany({
      where: { postId: post.id },
    });
    assert.equal(votes.length, 1);
    assert.equal(votes[0].actorId, voter.id);
    assert.equal(votes[0].optionIndex, 1);

    const poll = await tx.query.pollTable.findFirst({
      where: { postId: post.id },
    });
    assert.equal(poll?.votersCount, 1);
    const options = await tx.query.pollOptionTable.findMany({
      where: { postId: post.id },
      orderBy: { index: "asc" },
    });
    assert.deepEqual(
      options.map((option) => option.votesCount),
      [0, 1],
    );
  });
});

test("onPostCreated ignores rejected poll vote attempts", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "inboxrejectedpollauthor",
      name: "Inbox Rejected Poll Author",
      email: "inboxrejectedpollauthor@example.com",
    });
    const voter = await insertRemoteActor(tx, {
      username: "inboxrejectedpollvoter",
      name: "Inbox Rejected Poll Voter",
      host: "remote.example",
      iri: "https://remote.example/users/inboxrejectedpollvoter",
    });
    const post = await insertQuestionPoll(tx, {
      account: author.account,
      optionTitles: ["Deno", "Node.js"],
    });
    assert.ok(post != null);
    const create = new Create({
      id: new URL("https://remote.example/votes/rejected/activity"),
      actor: new URL(voter.iri),
      object: new Note({
        id: new URL("https://remote.example/votes/rejected"),
        attribution: new URL(voter.iri),
        name: "Node.js",
        replyTarget: new URL(post.iri),
      }),
    });
    const fedCtx = createFedCtx(tx) as unknown as InboxContext<ContextData>;

    await onPostCreated(fedCtx, create);
    await onPostCreated(fedCtx, create);
    await onPostCreated(
      fedCtx,
      new Create({
        id: new URL("https://remote.example/votes/unknown/activity"),
        actor: new URL(voter.iri),
        object: new Note({
          id: new URL("https://remote.example/votes/unknown"),
          attribution: new URL(voter.iri),
          name: "Bun",
          replyTarget: new URL(post.iri),
        }),
      }),
    );

    const votes = await tx.query.pollVoteTable.findMany({
      where: { postId: post.id },
    });
    assert.equal(votes.length, 1);

    const replies = await tx.query.postTable.findMany({
      where: { replyTargetId: post.id },
    });
    assert.equal(replies.length, 0);
  });
});

test("onPostCreated stores named replies to questions as posts", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "inboxnamedreplypollauthor",
      name: "Inbox Named Reply Poll Author",
      email: "inboxnamedreplypollauthor@example.com",
    });
    const replier = await insertRemoteActor(tx, {
      username: "inboxnamedreplyreplier",
      name: "Inbox Named Reply Replier",
      host: "remote.example",
      iri: "https://remote.example/users/inboxnamedreplyreplier",
    });
    const post = await insertQuestionPoll(tx, {
      account: author.account,
      optionTitles: ["Deno", "Node.js"],
    });
    assert.ok(post != null);

    await onPostCreated(
      createFedCtx(tx) as unknown as InboxContext<ContextData>,
      new Create({
        id: new URL("https://remote.example/replies/named/activity"),
        actor: new URL(replier.iri),
        object: new Note({
          id: new URL("https://remote.example/replies/named"),
          attribution: new URL(replier.iri),
          name: "Bun",
          content: "I prefer Bun, even though it is not an option.",
          replyTarget: new URL(post.iri),
        }),
      }),
    );

    const votes = await tx.query.pollVoteTable.findMany({
      where: { postId: post.id },
    });
    assert.equal(votes.length, 0);

    const replies = await tx.query.postTable.findMany({
      where: { replyTargetId: post.id },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].name, "Bun");
    assert.match(replies[0].contentHtml, /prefer Bun/);
  });
});

test("inbox stores direct replies when their parent cannot be fetched", async () => {
  await withRollback(async (tx) => {
    const accounts = await Promise.all(
      ["replyrecipientone", "replyrecipienttwo"].map((username) =>
        insertAccountWithActor(tx, {
          username,
          name: username,
          email: `${username}@example.com`,
        }),
      ),
    );
    const { actor: outsider } = await insertAccountWithActor(tx, {
      username: "replyoutsider",
      name: "Reply outsider",
      email: "replyoutsider@example.com",
    });
    const recipients = accounts.map(({ account }) => account);
    const replier = await insertRemoteActor(tx, {
      username: "private-replier",
      name: "Private replier",
      host: "remote.example",
    });
    const parent = new URL("https://origin.example/posts/private-parent");
    const replierUri = new URL(replier.iri);
    let parentLookups = 0;
    const documentLoader: InboxContext<ContextData>["documentLoader"] = async (
      url,
    ) => {
      assert.equal(url, parent.href);
      parentLookups++;
      throw new Error("403 Forbidden");
    };
    const inbox = Object.assign(createFedCtx(tx), {
      documentLoader,
    }) as unknown as InboxContext<ContextData>;
    const id = new URL("https://remote.example/replies/private");
    const to = recipients.map((account) => new URL(account.actor.iri));
    const reply = (content: string) =>
      new Note({
        id,
        attribution: replierUri,
        content,
        name: "Named reply",
        tos: to,
        tags: [new Mention({ href: to[0] })],
        replyTarget: parent,
      });
    const create = new Create({
      id: new URL(`${id.href}/create`),
      actor: replierUri,
      object: reply("Private reply"),
    });
    await onPostCreated(inbox, create);
    await onPostCreated(inbox, create);

    const saved = await tx.query.postTable.findFirst({
      where: { iri: id.href },
    });
    assert.ok(saved != null);
    assert.equal(saved.visibility, "direct");
    assert.equal(saved.replyTargetId, null);
    assert.equal(saved.replyTargetIri, parent.href);
    assert.ok(parentLookups > 0);

    const notifications = await tx.query.notificationTable.findMany({
      where: { postId: saved.id },
    });
    assert.deepEqual(
      notifications.map(({ type, accountId }) => [type, accountId]).sort(),
      recipients.map(({ id }) => ["mention", id]).sort(),
    );

    for (const recipient of recipients) {
      const visible = await tx.query.postTable.findFirst({
        where: { id: saved.id, ...getPostVisibilityFilter(recipient.actor) },
      });
      assert.equal(visible?.id, saved.id);
    }
    assert.equal(
      await tx.query.postTable.findFirst({
        where: { id: saved.id, ...getPostVisibilityFilter(outsider) },
      }),
      undefined,
    );

    await onPostUpdated(
      inbox,
      new Update({
        id: new URL(`${id.href}/update`),
        actor: replierUri,
        object: reply("Edited private reply"),
      }),
    );
    const updated = await tx.query.postTable.findFirst({
      where: { id: saved.id },
    });
    assert.match(updated?.contentHtml ?? "", /Edited private reply/);
    assert.equal(updated?.replyTargetIri, parent.href);

    const publicId = new URL("https://remote.example/replies/public");
    await onPostCreated(
      inbox,
      new Create({
        id: new URL(`${publicId.href}/create`),
        actor: replierUri,
        object: new Note({
          id: publicId,
          attribution: replierUri,
          to: PUBLIC_COLLECTION,
          content: "Public reply",
          replyTarget: parent,
        }),
      }),
    );
    assert.equal(
      await tx.query.postTable.findFirst({ where: { iri: publicId.href } }),
      undefined,
    );

    const voteId = new URL("https://remote.example/replies/unresolved-vote");
    await onPostCreated(
      inbox,
      new Create({
        id: new URL(`${voteId.href}/create`),
        actor: replierUri,
        object: new Note({
          id: voteId,
          attribution: replierUri,
          name: "Deno",
          content: "",
          tos: to,
          tags: to.map((href) => new Mention({ href })),
          replyTarget: new Tombstone({ id: parent }),
        }),
      }),
    );
    assert.equal(
      await tx.query.postTable.findFirst({ where: { iri: voteId.href } }),
      undefined,
    );
  });
});

test("inbox distinguishes named replies from votes when a remote poll is unavailable", async () => {
  await withRollback(async (tx) => {
    const author = await insertRemoteActor(tx, {
      username: "remote-poll-author",
      name: "Remote poll author",
      host: "remote.example",
    });
    const sender = await insertRemoteActor(tx, {
      username: "remote-poll-sender",
      name: "Remote poll sender",
      host: "remote.example",
    });
    const account = await insertAccountWithActor(tx, {
      username: "remotepollrecipient",
      name: "Remote poll recipient",
      email: "remotepollrecipient@example.com",
    });
    const questionId = new URL("https://remote.example/polls/retry");
    const questionProps = {
      attribution: new URL(author.iri),
      to: PUBLIC_COLLECTION,
      content: "<p>Which runtime?</p>",
      endTime: Temporal.Instant.from("2099-01-01T00:00:00Z"),
      exclusiveOptions: [
        new Note({ name: "Deno" }),
        new Note({ name: "Node.js" }),
      ],
    };
    const question = new Question({ ...questionProps, id: questionId });
    const questionDocument = await question.toJsonLd();
    const staleQuestionId = new URL(
      "https://remote.example/polls/stale-update-target",
    );
    const staleQuestionDocument = await new Question({
      ...questionProps,
      id: staleQuestionId,
    }).toJsonLd();
    let staleParentLookups = 0;
    const replayQuestionId = new URL("https://remote.example/polls/replay");
    const replayQuestion = new Question({
      ...questionProps,
      id: replayQuestionId,
    });
    const replayDocument = await replayQuestion.toJsonLd();
    let replayParentReachable = false;
    const missingOptionId = new URL(
      "https://remote.example/polls/missing-option",
    );
    const declaredAlias = new URL("https://remote.example/posts/parent-alias");
    const unavailableDocument = await new Tombstone({
      id: new URL("https://remote.example/posts/parent-canonical"),
    }).toJsonLd();
    let attempts = 0;
    const documentLoader: InboxContext<ContextData>["documentLoader"] = async (
      url,
    ) => {
      if (url === staleQuestionId.href) {
        staleParentLookups++;
        return {
          document: staleQuestionDocument,
          documentUrl: url,
          contextUrl: null,
        };
      }
      if (url === replayQuestionId.href) {
        if (!replayParentReachable) throw new Error("Parent not reachable yet");
        return { document: replayDocument, documentUrl: url, contextUrl: null };
      }
      if (url === missingOptionId.href)
        throw new Error("Unavailable poll option");
      if (url === declaredAlias.href) {
        return {
          document: unavailableDocument,
          documentUrl: url,
          contextUrl: null,
        };
      }
      assert.equal(url, questionId.href);
      if (++attempts === 1) throw new Error("Transient parent lookup failure");
      return { document: questionDocument, documentUrl: url, contextUrl: null };
    };
    const inbox = Object.assign(createFedCtx(tx), {
      documentLoader,
    }) as unknown as InboxContext<ContextData>;
    const attribution = new URL(sender.iri);
    const recipient = new URL(account.actor.iri);
    const note = (id: URL, name: string, replyTarget: URL | Question) =>
      new Note({
        id,
        attribution,
        to: recipient,
        tags: [new Mention({ href: recipient })],
        name,
        content: "My preference",
        replyTarget,
      });
    const create = (id: URL, name: string, replyTarget: URL | Question) =>
      new Create({
        id: new URL(`${id.href}/create`),
        actor: attribution,
        object: note(id, name, replyTarget),
      });
    const update = (id: URL, name: string, replyTarget: URL | Question) =>
      new Update({
        id: new URL(`${id.href}/update`),
        actor: attribution,
        object: note(id, name, replyTarget),
      });

    const voteId = new URL("https://remote.example/polls/vote-with-body");
    await onPostCreated(inbox, create(voteId, "Node.js", questionId));
    assert.equal(attempts, 2);
    assert.equal(
      await tx.query.postTable.findFirst({ where: { iri: voteId.href } }),
      undefined,
    );
    const storedQuestion = await tx.query.postTable.findFirst({
      where: { iri: questionId.href },
    });
    assert.ok(storedQuestion != null);
    const vote = await tx.query.pollVoteTable.findFirst({
      where: { postId: storedQuestion.id, actorId: sender.id },
    });
    assert.equal(vote?.optionIndex, 1);

    const unavailableQuestion = new Question({
      ...questionProps,
      id: new URL("https://remote.example/polls/unavailable"),
      replyTarget: new Tombstone({
        id: new URL("https://remote.example/posts/unavailable"),
      }),
    });
    const replyId = new URL("https://remote.example/polls/ordinary-reply");
    await onPostCreated(
      inbox,
      create(replyId, "Neither option", unavailableQuestion),
    );
    const reply = await tx.query.postTable.findFirst({
      where: { iri: replyId.href },
    });
    assert.equal(reply?.replyTargetId, null);
    assert.equal(reply?.replyTargetIri, unavailableQuestion.id?.href);

    const aliasReplyId = new URL(
      "https://remote.example/replies/to-parent-alias",
    );
    await onPostCreated(
      inbox,
      create(aliasReplyId, "Named reply", declaredAlias),
    );
    const aliasReply = await tx.query.postTable.findFirst({
      where: { iri: aliasReplyId.href },
    });
    assert.equal(aliasReply?.replyTargetIri, declaredAlias.href);

    const voteUpdateId = new URL("https://remote.example/replies/vote-update");
    await onPostUpdated(
      inbox,
      update(voteUpdateId, "Deno", unavailableQuestion),
    );
    assert.equal(
      await tx.query.postTable.findFirst({ where: { iri: voteUpdateId.href } }),
      undefined,
    );
    const replyUpdateId = new URL(
      "https://remote.example/replies/comment-update",
    );
    await onPostUpdated(
      inbox,
      update(replyUpdateId, "Neither option", unavailableQuestion),
    );
    const replyUpdate = await tx.query.postTable.findFirst({
      where: { iri: replyUpdateId.href },
    });
    assert.equal(replyUpdate?.replyTargetId, null);
    assert.equal(replyUpdate?.replyTargetIri, unavailableQuestion.id?.href);

    const missingOptionQuestion = unavailableQuestion.clone({
      id: new URL("https://remote.example/polls/unavailable-option"),
      exclusiveOptions: [missingOptionId],
    });
    const missingOptionVoteId = new URL(
      "https://remote.example/replies/unavailable-option",
    );
    await assert.rejects(
      onPostUpdated(
        inbox,
        update(missingOptionVoteId, "Deno", missingOptionQuestion),
      ),
      /Unavailable poll option/,
    );
    assert.equal(
      await tx.query.postTable.findFirst({
        where: { iri: missingOptionVoteId.href },
      }),
      undefined,
    );

    const accessibleQuestionId = new URL(
      "https://remote.example/polls/accessible",
    );
    const accessibleQuestion = new Question({
      ...questionProps,
      id: accessibleQuestionId,
    });
    const uncachedUpdateId = new URL(
      "https://remote.example/replies/uncached-question",
    );
    await onPostUpdated(
      inbox,
      update(uncachedUpdateId, "Deno", accessibleQuestion),
    );
    const accessiblePoll = await tx.query.postTable.findFirst({
      where: { iri: accessibleQuestionId.href },
    });
    assert.ok(accessiblePoll != null);
    const cachedUpdateId = new URL(
      "https://remote.example/replies/cached-question",
    );
    await onPostUpdated(
      inbox,
      update(cachedUpdateId, "Deno", accessibleQuestion),
    );
    for (const id of [uncachedUpdateId, cachedUpdateId]) {
      const reply = await tx.query.postTable.findFirst({
        where: { iri: id.href },
      });
      assert.equal(reply?.replyTargetId, accessiblePoll.id);
    }
    assert.equal(
      await tx.query.pollVoteTable.findFirst({
        where: { postId: accessiblePoll.id, actorId: sender.id },
      }),
      undefined,
    );

    await onPostCreated(
      inbox,
      new Create({
        id: new URL(`${cachedUpdateId.href}/create`),
        actor: attribution,
        object: new Note({
          id: cachedUpdateId,
          attribution,
          to: recipient,
          tags: [new Mention({ href: recipient })],
          name: "Deno",
          replyTarget: accessibleQuestion,
        }),
      }),
    );
    assert.equal(
      await tx.query.pollVoteTable.findFirst({
        where: { postId: accessiblePoll.id, actorId: sender.id },
      }),
      undefined,
    );

    const currentPost = await insertRemotePost(tx, {
      actorId: sender.id,
      contentHtml: "<p>Current post</p>",
      visibility: "direct",
    });
    const staleReplyId = new URL(currentPost.iri);
    await onPostUpdated(
      inbox,
      new Update({
        id: new URL(`${staleReplyId.href}/update`),
        actor: attribution,
        object: note(staleReplyId, "Deno", staleQuestionId).clone({
          updated: Temporal.Instant.from("2000-01-01T00:00:00Z"),
        }),
      }),
    );
    assert.equal(staleParentLookups, 0);
    assert.equal(
      await tx.query.postTable.findFirst({
        where: { iri: staleQuestionId.href },
      }),
      undefined,
    );

    const replayId = new URL("https://remote.example/replies/replayed");
    await onPostCreated(inbox, create(replayId, "Deno", replayQuestionId));
    const savedBeforeReplay = await tx.query.postTable.findFirst({
      where: { iri: replayId.href },
    });
    assert.ok(savedBeforeReplay != null);
    assert.equal(savedBeforeReplay.replyTargetId, null);

    replayParentReachable = true;
    await onPostCreated(inbox, create(replayId, "Deno", replayQuestionId));
    await onPostCreated(inbox, create(replayId, "Deno", replayQuestionId));
    const savedAfterReplay = await tx.query.postTable.findFirst({
      where: { iri: replayId.href },
    });
    assert.equal(savedAfterReplay?.id, savedBeforeReplay.id);
    const replayPoll = await tx.query.postTable.findFirst({
      where: { iri: replayQuestionId.href },
    });
    assert.ok(replayPoll != null);
    assert.equal(savedAfterReplay?.replyTargetId, replayPoll.id);
    assert.equal(
      await tx.query.pollVoteTable.findFirst({
        where: { postId: replayPoll.id, actorId: sender.id },
      }),
      undefined,
    );
  });
});

test("inbox stores a direct reply to a cached private poll without voting or notifying the parent author", async () => {
  await withRollback(async (tx) => {
    const { account: author } = await insertAccountWithActor(tx, {
      username: "privatepollauthor",
      name: "Private poll author",
      email: "privatepollauthor@example.com",
    });
    const { account: recipient } = await insertAccountWithActor(tx, {
      username: "privatepollrecipient",
      name: "Private poll recipient",
      email: "privatepollrecipient@example.com",
    });
    const sender = await insertRemoteActor(tx, {
      username: "privatepollsender",
      name: "privatepollsender",
      host: "remote.example",
    });
    const poll = await insertQuestionPoll(tx, {
      account: author,
      optionTitles: ["Deno"],
      visibility: "direct",
    });
    assert.ok(poll);
    const ctx = createFedCtx(tx) as unknown as InboxContext<ContextData>;
    for (const name of ["Ordinary reply", "Deno"]) {
      const id = new URL(
        `https://remote.example/private-poll/${generateUuidV7()}`,
      );
      await onPostCreated(
        ctx,
        new Create({
          id: new URL(`${id.href}/create`),
          actor: new URL(sender.iri),
          object: new Note({
            id,
            attribution: new URL(sender.iri),
            name,
            content: "Independent audience",
            to: new URL(recipient.actor.iri),
            replyTarget: new URL(poll.iri),
          }),
        }),
      );
      const saved = await tx.query.postTable.findFirst({
        where: { iri: id.href },
      });
      if (name === "Deno") {
        assert.equal(saved, undefined);
      } else {
        assert.ok(saved);
        assert.equal(saved.replyTargetId, poll.id);
        const notifications = await tx.query.notificationTable.findMany({
          where: { postId: saved.id },
        });
        assert.deepEqual(
          notifications.map(({ accountId }) => accountId),
          [recipient.id],
        );
      }
    }
    assert.equal(
      await tx.query.pollVoteTable.findFirst({ where: { postId: poll.id } }),
      undefined,
    );
  });
});

test("inbox rechecks a poll stored during an unsuccessful parent preflight", async () => {
  await withRollback(async (tx) => {
    const { account } = await insertAccountWithActor(tx, {
      username: "latepoll",
      name: "Late poll",
      email: "latepoll@example.com",
    });
    const sender = await insertRemoteActor(tx, {
      username: "latepollsender",
      name: "latepollsender",
      host: "remote.example",
    });
    for (const name of ["Deno", "Ordinary reply"]) {
      const postId = generateUuidV7();
      const parent = new URL(`http://localhost/objects/${postId}`);
      let lookups = 0;
      const documentLoader: InboxContext<ContextData>["documentLoader"] =
        async (url) => {
          assert.equal(url, parent.href);
          if (++lookups === 2) {
            await insertQuestionPoll(tx, {
              account,
              postId,
              optionTitles: ["Deno"],
            });
          }
          throw new Error("Parent not available from the loader");
        };
      const ctx = Object.assign(createFedCtx(tx), {
        documentLoader,
      }) as unknown as InboxContext<ContextData>;
      const id = new URL(
        `https://remote.example/late-poll/${generateUuidV7()}`,
      );
      await onPostCreated(
        ctx,
        new Create({
          id: new URL(`${id.href}/create`),
          actor: new URL(sender.iri),
          object: new Note({
            id,
            attribution: new URL(sender.iri),
            name,
            content: "I have a preference",
            to: new URL(account.actor.iri),
            replyTarget: parent,
          }),
        }),
      );
      const saved = await tx.query.postTable.findFirst({
        where: { iri: id.href },
      });
      const vote = await tx.query.pollVoteTable.findFirst({
        where: { postId, actorId: sender.id },
      });
      assert.equal(lookups, 2);
      if (name === "Deno") {
        assert.equal(saved, undefined);
        assert.equal(vote?.optionIndex, 0);
      } else {
        assert.equal(saved?.replyTargetId, postId);
        assert.equal(vote, undefined);
      }
    }
  });
});
