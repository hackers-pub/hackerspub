import assert from "node:assert";
import test, { mock } from "node:test";
import {
  Announce,
  Article,
  Collection,
  Emoji,
  EmojiReact,
  Image,
  InteractionPolicy,
  InteractionRule,
  Like,
  Mention,
  Note,
  Object as ActivityPubObject,
  PUBLIC_COLLECTION,
  Person,
  Question,
  QuoteAuthorization,
  Video,
} from "@fedify/vocab";
import { eq } from "drizzle-orm";
import { getPostByUsernameAndId } from "./post/core.ts";
import {
  deletePersistedPost,
  deleteSharedPost,
  persistPost,
  persistSharedPost,
} from "./post/remote.ts";
import {
  getAllowedQuoteTargetForActor,
  getPostVisibilityFilter,
} from "./post/visibility.ts";
import {
  actorTable,
  instanceTable,
  postTable,
  quoteAuthorizationTable,
  quoteRequestTable,
  reactionTable,
} from "./schema.ts";
import { withTransaction } from "./tx.ts";
import { generateUuidV7, type Uuid } from "./uuid.ts";
import {
  createFedCtx,
  insertAccountWithActor,
  insertNotePost,
  insertPostLink,
  insertRemoteActor,
  insertRemotePost,
  withRollback,
  withMockFetch,
} from "../test/postgres.ts";
import { db, postgres } from "../test/database.ts";

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  message: string,
): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const value = await read();
    if (value != null) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

async function finishWithin<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error("Cancellation did not finish within five seconds."),
            ),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("getPostByUsernameAndId() requires a full handle and returns a matching post", async () => {
  await withRollback(async (tx) => {
    const account = await insertAccountWithActor(tx, {
      username: "getpostowner",
      name: "Get Post Owner",
      email: "getpostowner@example.com",
    });
    const { post } = await insertNotePost(tx, {
      account: account.account,
      content: "Lookup by handle",
    });

    assert.equal(
      await getPostByUsernameAndId(
        tx,
        account.account.username,
        post.id,
        account.account,
      ),
      undefined,
    );

    const found = await getPostByUsernameAndId(
      tx,
      `${account.account.username}@localhost`,
      post.id,
      account.account,
    );

    assert.ok(found != null);
    assert.equal(found.id, post.id);
    assert.equal(found.actor.id, account.actor.id);
  });
});

test("deletePersistedPost() removes a remote reply and decrements the parent reply count", async () => {
  await withRollback(async (tx) => {
    const remoteAuthorSuffix = crypto
      .randomUUID()
      .replaceAll("-", "")
      .slice(0, 8);
    const remoteActor = await insertRemoteActor(tx, {
      username: `remoteauthor${remoteAuthorSuffix}`,
      name: "Remote Author",
      host: "remote.example",
    });
    const parent = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Remote parent</p>",
    });
    const reply = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Remote reply</p>",
      replyTargetId: parent.id,
    });
    await tx
      .update(postTable)
      .set({ repliesCount: 1 })
      .where(eq(postTable.id, parent.id));

    const deleted = await deletePersistedPost(
      tx,
      new URL(reply.iri),
      new URL(remoteActor.iri),
    );

    assert.equal(deleted, true);
    const remainingReply = await tx.query.postTable.findFirst({
      where: { id: reply.id },
    });
    assert.equal(remainingReply, undefined);

    const updatedParent = await tx.query.postTable.findFirst({
      where: { id: parent.id },
    });
    assert.ok(updatedParent != null);
    assert.equal(updatedParent.repliesCount, 0);
  });
});

test("deleteSharedPost() removes a remote share and decrements the target share count", async () => {
  await withRollback(async (tx) => {
    const remoteSharerSuffix = crypto
      .randomUUID()
      .replaceAll("-", "")
      .slice(0, 8);
    const remoteActor = await insertRemoteActor(tx, {
      username: `remotesharer${remoteSharerSuffix}`,
      name: "Remote Sharer",
      host: "remote.example",
    });
    const original = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Original remote post</p>",
    });
    const share = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Shared remote post</p>",
      sharedPostId: original.id,
    });
    await tx
      .update(postTable)
      .set({ sharesCount: 1 })
      .where(eq(postTable.id, original.id));

    const deletedShare = await deleteSharedPost(
      tx,
      new URL(share.iri),
      new URL(remoteActor.iri),
    );

    assert.ok(deletedShare != null);
    assert.equal(deletedShare.id, share.id);
    assert.equal(deletedShare.actor.id, remoteActor.id);

    const remainingShare = await tx.query.postTable.findFirst({
      where: { id: share.id },
    });
    assert.equal(remainingShare, undefined);

    const updatedOriginal = await tx.query.postTable.findFirst({
      where: { id: original.id },
    });
    assert.ok(updatedOriginal != null);
    assert.equal(updatedOriginal.sharesCount, 0);
  });
});

test("persistPost() shares its overall budget with video attachments", async () => {
  await withRollback(async (tx) => {
    const actor = await insertRemoteActor(tx, {
      username: "videobudget",
      name: "Video Budget",
      host: "remote.example",
    });
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    let streamController: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        streamController = value;
        value.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    await withMockFetch(
      async () => {
        started.resolve();
        return new Response(body, { headers: { "Content-Type": "video/mp4" } });
      },
      async () => {
        const pending = persistPost(
          createFedCtx(tx),
          new Note({
            id: new URL("https://remote.example/objects/video-budget"),
            attribution: new URL(actor.iri),
            to: PUBLIC_COLLECTION,
            content: "A post with a stalled video",
            attachments: [
              new Video({
                url: new URL("https://remote.example/stalled.mp4"),
                width: 16,
                height: 16,
              }),
            ],
          }),
          { signal: controller.signal },
        );
        await started.promise;
        controller.abort();
        try {
          assert.ok((await finishWithin(pending)) != null);
          assert.equal(cancelled, true);
        } finally {
          if (!cancelled) streamController!.close();
          await pending;
        }
      },
    );
  });
});

test("persistPost() reads existing remote post state once per version", async () => {
  await withRollback(async (tx) => {
    const actor = await insertRemoteActor(tx, {
      username: "poststatesnapshot",
      name: "Post state snapshot",
      host: "remote.example",
    });
    const context = createFedCtx(tx);
    const iri = new URL("https://remote.example/posts/state-snapshot");
    const queries: string[] = [];
    const originalDebug = postgres.options.debug;
    postgres.options.debug = (_connection, query) => queries.push(query);
    try {
      let originalId: Uuid | undefined;
      for (const [index, content] of [
        "Original body",
        "Updated body",
      ].entries()) {
        queries.length = 0;
        const post = await persistPost(
          context,
          new Note({
            id: iri,
            attribution: new URL(actor.iri),
            to: PUBLIC_COLLECTION,
            content,
            updated: Temporal.Instant.from(`2026-10-0${index + 1}T00:00:00Z`),
          }),
          { fetchRemote: false },
        );
        assert.ok(post != null);
        assert.equal(post.contentHtml, content);
        if (originalId == null) originalId = post.id;
        assert.equal(post.id, originalId);
        const stateReads = queries.filter(
          (query) =>
            query.startsWith("select ") &&
            query.includes('from "post" as "d0"') &&
            query.includes('where "d0"."iri" ='),
        );
        assert.equal(
          stateReads.length,
          1,
          "Version validation and change detection must share one state read",
        );
      }
    } finally {
      postgres.options.debug = originalDebug;
    }
  });
});

test("persistPost() refreshes state after importing the author's featured posts", async () => {
  await withRollback(async (tx) => {
    const targetActor = await insertRemoteActor(tx, {
      username: "featuredsnapshottarget",
      name: "Featured snapshot target",
      host: "remote.example",
    });
    const target = await insertRemotePost(tx, { actorId: targetActor.id });
    const iri = new URL("https://remote.example/posts/featured-snapshot");
    const authorIri = new URL("https://remote.example/users/featured-snapshot");
    const oldVersion = new Note({
      id: iri,
      attribution: authorIri,
      to: PUBLIC_COLLECTION,
      content: "Old body with a quote",
      quote: new URL(target.iri),
      updated: Temporal.Instant.from("2026-10-01T00:00:00Z"),
    });
    const author = new Person({
      id: authorIri,
      preferredUsername: "featuredsnapshot",
      inbox: new URL("https://remote.example/inbox"),
      featured: new Collection({ items: [oldVersion] }),
    });
    const newVersion = new Note({
      id: iri,
      attribution: author,
      to: PUBLIC_COLLECTION,
      content: "New body without a quote",
      updated: Temporal.Instant.from("2026-10-02T00:00:00Z"),
    });
    await withMockFetch(
      async () => new Response("{}", { status: 404 }),
      async () => {
        const saved = await persistPost(createFedCtx(tx), newVersion);
        assert.ok(saved != null);
        assert.equal(saved.contentHtml, "New body without a quote");
        assert.equal(saved.quotedPostId, null);
        const actualQuotes = await tx.query.postTable.findMany({
          where: { quotedPostId: target.id },
        });
        const storedTarget = await tx.query.postTable.findFirst({
          where: { id: target.id },
        });
        assert.ok(storedTarget != null);
        assert.equal(actualQuotes.length, 0);
        assert.equal(storedTarget.quotesCount, 0);
      },
    );
  });
});

test("persistPost() stores remote attachments in bounded database batches", async (t) => {
  await withRollback(async (tx) => {
    const actor = await insertRemoteActor(tx, {
      username: "mediainsertbatch",
      name: "Media Insert Batch",
      host: "remote.example",
    });
    const queries: string[] = [];
    const originalDebug = postgres.options.debug;
    postgres.options.debug = (_connection, query) => {
      queries.push(query);
    };
    let inserts = 0;
    try {
      await withMockFetch(
        async () =>
          new Response(new Uint8Array([1, 2, 3]), {
            headers: { "Content-Type": "image/png" },
          }),
        async () => {
          const post = await persistPost(
            createFedCtx(tx),
            new Note({
              id: new URL("https://remote.example/posts/media-insert-batch"),
              attribution: new URL(actor.iri),
              to: PUBLIC_COLLECTION,
              content: "Many images",
              attachments: Array.from(
                { length: 8 },
                (_, index) =>
                  new Image({
                    url: new URL(`https://remote.example/images/${index}.png`),
                    name: `Image ${index}`,
                    width: 100 + index,
                    height: 200 + index,
                    sensitive: index % 2 === 0,
                  }),
              ),
            }),
          );
          assert.ok(post != null);
          inserts = queries.filter((query) =>
            query.startsWith('insert into "post_medium"'),
          ).length;
          const media = await tx.query.postMediumTable.findMany({
            where: { postId: post.id },
            orderBy: { index: "asc" },
          });
          assert.deepEqual(
            media.map((medium) => [
              medium.index,
              medium.url,
              medium.alt,
              medium.width,
              medium.height,
              medium.sensitive,
            ]),
            Array.from({ length: 8 }, (_, index) => [
              index,
              `https://remote.example/images/${index}.png`,
              `Image ${index}`,
              100 + index,
              200 + index,
              index % 2 === 0,
            ]),
          );
        },
      );
    } finally {
      postgres.options.debug = originalDebug;
    }
    t.diagnostic(`Eight attachments emitted ${inserts} media inserts`);
    assert.ok(
      inserts > 0 && inserts <= 2,
      `Eight attachments emitted ${inserts} inserts`,
    );
  });
});

test("persistPost() stores manual quote request policies separately", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "manualquotepersist",
      name: "Manual Quote Persist",
      host: "remote.example",
    });
    const post = new Note({
      id: new URL("https://remote.example/objects/manual-quote-policy"),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Manual quote policy",
      interactionPolicy: new InteractionPolicy({
        canQuote: new InteractionRule({
          manualApproval: PUBLIC_COLLECTION,
        }),
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), post);

    assert.ok(persisted != null);
    assert.equal(persisted.quotePolicy, "self");
    assert.equal(persisted.quoteRequestPolicy, "everyone");
  });
});

test("persistPost() backfills a remote Note emojiReactions collection", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "noteemojiimportauthor",
      name: "Note Emoji Import Author",
      host: "remote.example",
    });
    const reactor = await insertRemoteActor(tx, {
      username: "noteemojiimportreactor",
      name: "Note Emoji Import Reactor",
      host: "remote.example",
    });
    const postIri = new URL("https://remote.example/objects/emoji-note");
    const offTargetPost = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Not the emojiReactions collection owner</p>",
    });
    const customEmojiIri = new URL("https://remote.example/emojis/party");
    const customEmoji = new Emoji({
      id: customEmojiIri,
      name: ":party:",
      icon: new Image({
        mediaType: "image/png",
        url: new URL("https://remote.example/emoji/party.png"),
      }),
    });
    const post = new Note({
      id: postIri,
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Backfill note reactions",
      emojiReactions: new Collection({
        items: [
          new Like({
            id: new URL("https://remote.example/likes/note-heart"),
            actor: new URL(reactor.iri),
            object: postIri,
            content: "❤️",
          }),
          new Like({
            id: new URL("https://remote.example/likes/note-heart-duplicate"),
            actor: new URL(reactor.iri),
            object: postIri,
            content: "❤️",
          }),
          new EmojiReact({
            id: new URL("https://remote.example/reactions/note-party"),
            actor: new URL(reactor.iri),
            object: postIri,
            content: ":party:",
            tags: [customEmoji],
          }),
          new EmojiReact({
            id: new URL("https://remote.example/reactions/note-missing"),
            actor: new URL(reactor.iri),
            object: postIri,
            content: ":missing:",
          }),
          new Like({
            id: new URL("https://remote.example/likes/note-off-target"),
            actor: new URL(reactor.iri),
            object: new URL(offTargetPost.iri),
            content: "🔥",
          }),
          new Note({
            id: new URL("https://remote.example/objects/not-a-reaction"),
            attribution: new URL(reactor.iri),
            content: "not a reaction",
          }),
        ],
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), post);

    assert.ok(persisted != null);
    const storedCustomEmoji = await waitFor(
      () =>
        tx.query.customEmojiTable.findFirst({
          where: { iri: customEmojiIri.href },
        }),
      "Timed out waiting for custom emoji import.",
    );
    const storedPost = await waitFor(async () => {
      const row = await tx.query.postTable.findFirst({
        where: { id: persisted.id },
      });
      return row?.reactionsCounts["❤️"] === 1 &&
        row.reactionsCounts[storedCustomEmoji.id] === 1
        ? row
        : undefined;
    }, "Timed out waiting for Note emoji reaction backfill.");
    assert.deepEqual(storedPost.reactionsCounts, {
      "❤️": 1,
      [storedCustomEmoji.id]: 1,
    });

    const allReactions = await tx.query.reactionTable.findMany({
      where: { postId: persisted.id },
    });
    assert.deepEqual(
      allReactions.map((reaction) => reaction.emoji).sort(),
      ["❤️", null].sort(),
    );
    assert.equal(
      allReactions.some((reaction) => reaction.emoji === ":missing:"),
      false,
    );
    const offTargetReactions = await tx.query.reactionTable.findMany({
      where: { postId: offTargetPost.id },
    });
    assert.deepEqual(offTargetReactions, []);

    await tx
      .update(postTable)
      .set({ reactionsCounts: {} })
      .where(eq(postTable.id, persisted.id));

    const refetched = await persistPost(createFedCtx(tx), post);

    assert.ok(refetched != null);
    const recountedPost = await waitFor(async () => {
      const row = await tx.query.postTable.findFirst({
        where: { id: persisted.id },
      });
      return row?.reactionsCounts["❤️"] === 1 &&
        row.reactionsCounts[storedCustomEmoji.id] === 1
        ? row
        : undefined;
    }, "Timed out waiting for duplicate emoji reaction recount.");
    assert.deepEqual(recountedPost.reactionsCounts, {
      "❤️": 1,
      [storedCustomEmoji.id]: 1,
    });
  });
});

test("persistPost() backfills a remote Article emojiReactions collection", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "articleemojiimportauthor",
      name: "Article Emoji Import Author",
      host: "blog.example",
    });
    const reactor = await insertRemoteActor(tx, {
      username: "articleemojiimportreactor",
      name: "Article Emoji Import Reactor",
      host: "blog.example",
    });
    const articleIri = new URL(
      "https://blog.example/ap/articles/emoji-reactions",
    );
    const article = new Article({
      id: articleIri,
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      name: "Remote article reactions",
      content: "Backfill article reactions",
      emojiReactions: new Collection({
        id: new URL(
          "https://blog.example/ap/articles/emoji-reactions/reactions",
        ),
        items: [
          new EmojiReact({
            id: new URL("https://blog.example/reactions/article-fire"),
            actor: new URL(reactor.iri),
            object: articleIri,
            content: "🔥",
          }),
        ],
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), article);

    assert.ok(persisted != null);
    const storedPost = await waitFor(async () => {
      const row = await tx.query.postTable.findFirst({
        where: { id: persisted.id },
      });
      return row?.reactionsCounts["🔥"] === 1 ? row : undefined;
    }, "Timed out waiting for Article emoji reaction backfill.");
    assert.equal(storedPost.type, "Article");
  });
});

test("persistPost() backfills a remote Question emojiReactions collection", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "questionemojiimportauthor",
      name: "Question Emoji Import Author",
      host: "poll.example",
    });
    const reactor = await insertRemoteActor(tx, {
      username: "questionemojiimportreactor",
      name: "Question Emoji Import Reactor",
      host: "poll.example",
    });
    const questionIri = new URL(
      "https://poll.example/objects/question-emoji-reactions",
    );
    const question = new Question({
      id: questionIri,
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      name: "Poll reaction import",
      content: "Backfill question reactions",
      endTime: Temporal.Instant.from("2099-06-10T00:00:00.000Z"),
      exclusiveOptions: [new Note({ name: "Yes" }), new Note({ name: "No" })],
      emojiReactions: new Collection({
        id: new URL(
          "https://poll.example/objects/question-emoji-reactions/reactions",
        ),
        items: [
          new Like({
            id: new URL("https://poll.example/likes/question-heart"),
            actor: new URL(reactor.iri),
            object: questionIri,
            content: "❤️",
          }),
        ],
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), question);

    assert.ok(persisted != null);
    const storedPost = await waitFor(async () => {
      const row = await tx.query.postTable.findFirst({
        where: { id: persisted.id },
      });
      return row?.reactionsCounts["❤️"] === 1 ? row : undefined;
    }, "Timed out waiting for Question emoji reaction backfill.");
    assert.equal(storedPost.type, "Question");
  });
});

test("persistPost() starts emojiReactions backfill after transaction commit", async () => {
  const suffix = generateUuidV7().replaceAll("-", "").slice(0, 12);
  let postId: Uuid | undefined;
  const remoteHost = `emoji-after-${suffix}.example`;
  try {
    const fedCtx = createFedCtx(
      db as unknown as Parameters<typeof createFedCtx>[0],
    );

    let transactionOpen = true;
    let backfillStartedDuringTransaction = false;
    const postIri = new URL(
      `https://${remoteHost}/objects/emoji-after-commit-${suffix}`,
    );

    await withTransaction(fedCtx, async (context) => {
      const remoteActor = await insertRemoteActor(context.db, {
        username: `emojiafterauthor${suffix}`,
        name: "Emoji After Commit Author",
        host: remoteHost,
      });
      const reactor = await insertRemoteActor(context.db, {
        username: `emojiafterreactor${suffix}`,
        name: "Emoji After Commit Reactor",
        host: remoteHost,
      });
      const reactionCollection = new Collection({
        items: [
          new Like({
            id: new URL(
              `https://${remoteHost}/likes/emoji-after-commit-${suffix}`,
            ),
            actor: new URL(reactor.iri),
            object: postIri,
            content: "❤️",
          }),
        ],
      });
      const post = new Note({
        id: postIri,
        attribution: new URL(remoteActor.iri),
        to: PUBLIC_COLLECTION,
        content: "Backfill reactions after commit",
        emojiReactions: reactionCollection,
      });
      (
        post as unknown as {
          getEmojiReactions: typeof post.getEmojiReactions;
        }
      ).getEmojiReactions = async () => {
        if (transactionOpen) backfillStartedDuringTransaction = true;
        return reactionCollection;
      };

      context.afterCommit?.push(() => {
        transactionOpen = false;
      });
      const persisted = await persistPost(context, post);
      assert.ok(persisted != null);
      postId = persisted.id;
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(backfillStartedDuringTransaction, false);
    });

    const storedPost = await waitFor(async () => {
      const row = await db.query.postTable.findFirst({
        where: { id: postId! },
      });
      return row?.reactionsCounts["❤️"] === 1 ? row : undefined;
    }, "Timed out waiting for post-commit emoji reaction backfill.");
    assert.equal(storedPost.iri, postIri.href);
  } finally {
    if (postId != null) {
      await db.delete(reactionTable).where(eq(reactionTable.postId, postId));
      await db.delete(postTable).where(eq(postTable.id, postId));
    }
    await db.delete(actorTable).where(eq(actorTable.instanceHost, remoteHost));
    await db.delete(instanceTable).where(eq(instanceTable.host, remoteHost));
  }
});

test("persistPost() ignores ActivityPub mention hrefs when selecting link previews", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "nodebbauthor",
      name: "NodeBB Author",
      host: "forum.example",
    });
    const mentionedActor = await insertRemoteActor(tx, {
      username: "nodebbmention",
      name: "NodeBB Mention",
      host: "forum.example",
      url: "https://forum.example/user/nodebbmention",
    });
    const storyLink = await insertPostLink(tx, {
      url: "https://example.com/story?view=full",
      title: "Example story",
    });
    const sharedStoryUrl =
      "https://example.com/story?view=full#discussion-section";
    const post = new Note({
      id: new URL("https://forum.example/post/mention-link-preview"),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: `<p><a href="https://forum.example/user/nodebbmention">@nodebbmention</a> <a href="${sharedStoryUrl}">story</a></p>`,
      tags: [
        new Mention({
          href: new URL(mentionedActor.iri),
          name: "@nodebbmention@forum.example",
        }),
      ],
    });

    const persisted = await persistPost(createFedCtx(tx), post);

    assert.ok(persisted != null);
    assert.equal(persisted.linkId, storyLink.id);
    assert.equal(persisted.linkUrl, sharedStoryUrl);
    assert.equal(persisted.mentions.length, 1);
    assert.equal(persisted.mentions[0].actor.id, mentionedActor.id);
  });
});

for (const [label, remoteContext] of [
  [
    "invalid JSON-LD",
    {
      broken: {
        "@id": "https://broken.example/ns#broken",
        "@type": "not-an-absolute-iri",
      },
    },
  ],
  ["an unavailable context", "https://broken.example/context"],
  ["a cyclic context", "https://broken.example/cyclic-context"],
] as const) {
  test(`persistPost() keeps posts and known mentions when a remote mention has ${label}`, async () => {
    await withRollback(async (tx) => {
      const author = await insertRemoteActor(tx, {
        username: "brokenmentionauthor",
        name: "Broken Mention Author",
        host: "remote.example",
      });
      const mentionedActor = await insertRemoteActor(tx, {
        username: "knownmention",
        name: "Known Mention",
        host: "remote.example",
      });
      const brokenHref = "https://broken.example/actors/mentioned";
      const requestedUrls: string[] = [];
      const post = new Note({
        id: new URL("https://remote.example/posts/broken-mention"),
        attribution: new URL(author.iri),
        to: PUBLIC_COLLECTION,
        content: "A valid post with one malformed remote mention",
        tags: [
          new Mention({ href: new URL(mentionedActor.iri) }),
          new Mention({ href: new URL(brokenHref) }),
        ],
      });
      const persisted = await persistPost(createFedCtx(tx), post, {
        contextLoader: async (url) => {
          if (label === "a cyclic context") {
            return {
              contextUrl: null,
              documentUrl: url,
              document: { "@context": url },
            };
          }
          throw new TypeError("fetch failed");
        },
        documentLoader: async (url) => {
          requestedUrls.push(url);
          return {
            contextUrl: null,
            documentUrl: url,
            document: {
              "@context": remoteContext,
              id: url,
              type: "Person",
            },
          };
        },
      });
      assert.deepEqual(requestedUrls, [brokenHref]);
      assert.ok(persisted != null);
      assert.equal(persisted.iri, post.id?.href);
      assert.deepEqual(
        persisted.mentions.map((mention) => mention.actor.id),
        [mentionedActor.id],
      );
      assert.ok(
        await tx.query.postTable.findFirst({ where: { id: persisted.id } }),
      );
    });
  });
}

test("persistPost() preserves database failures while resolving mentions", async (t) => {
  await withRollback(async (tx) => {
    const author = await insertRemoteActor(tx, {
      username: "mentiondbfailure",
      name: "Mention DB Failure",
      host: "remote.example",
    });
    const error = new Error("Mention database query failed");
    t.mock.method(tx.query.actorTable, "findMany", () => Promise.reject(error));
    const post = new Note({
      id: new URL("https://remote.example/posts/mention-db-failure"),
      attribution: new URL(author.iri),
      to: PUBLIC_COLLECTION,
      content: "A post whose mention lookup database is unavailable",
      tags: [
        new Mention({ href: new URL("https://remote.example/actors/mention") }),
      ],
    });
    await assert.rejects(
      persistPost(createFedCtx(tx), post),
      (caught) => caught === error,
    );
  });
});

for (const name of ["Error", "jsonld.OptionsError"]) {
  test(`persistPost() preserves unexpected mention parser errors (${name})`, async (t) => {
    await withRollback(async (tx) => {
      const author = await insertRemoteActor(tx, {
        username: "mentionparserfailure",
        name: "Mention Parser Failure",
        host: "remote.example",
      });
      const error = new Error("Unexpected parser failure");
      error.name = name;
      t.mock.method(ActivityPubObject, "fromJsonLd", () =>
        Promise.reject(error),
      );
      const post = new Note({
        id: new URL("https://remote.example/posts/mention-parser-failure"),
        attribution: new URL(author.iri),
        to: PUBLIC_COLLECTION,
        content: "A post with an application parser failure",
        tags: [
          new Mention({
            href: new URL("https://remote.example/actors/mention"),
          }),
        ],
      });
      await assert.rejects(
        persistPost(createFedCtx(tx), post, {
          documentLoader: async (url) => ({
            contextUrl: null,
            documentUrl: url,
            document: {},
          }),
        }),
        (caught) => caught === error,
      );
    });
  });
}

test("persistPost() keeps address-only recipients when refreshing an inline direct reply", async () => {
  await withRollback(async (tx) => {
    const sender = await insertRemoteActor(tx, {
      username: "inlinedirectsender",
      name: "Inline direct sender",
      host: "remote.example",
    });
    const { actor: recipient } = await insertAccountWithActor(tx, {
      username: "inlinedirectrecipient",
      name: "Inline direct recipient",
      email: "inlinedirectrecipient@example.com",
    });
    const parentIri = new URL(
      "https://remote.example/objects/inline-direct-parent",
    );
    const childIri = new URL(
      "https://remote.example/objects/inline-direct-child",
    );
    const attribution = new URL(sender.iri);
    const parent = new Note({
      id: parentIri,
      attribution,
      to: PUBLIC_COLLECTION,
      content: "Parent",
    });
    const reply = new Note({
      id: childIri,
      attribution,
      to: new URL(recipient.iri),
      content: "Addressed reply",
      replyTarget: parentIri,
    });
    const ctx = createFedCtx(tx);
    const savedParent = await persistPost(ctx, parent);
    const savedReply = await persistPost(ctx, reply, {
      allowUnresolvedDirectReply: true,
    });
    assert.ok(savedParent && savedReply);

    await persistPost(
      ctx,
      parent.clone({
        replies: new Collection({
          id: new URL(`${parentIri.href}/replies`),
          totalItems: 1,
          items: [reply.clone({ content: "Updated inline reply" })],
        }),
      }),
      { replies: true },
    );

    const refreshed = await tx.query.postTable.findFirst({
      where: { iri: childIri.href, ...getPostVisibilityFilter(recipient) },
    });
    assert.ok(refreshed);
    assert.equal(refreshed.id, savedReply.id);
    assert.equal(refreshed.replyTargetId, savedParent.id);
    assert.match(refreshed.contentHtml, /Updated inline reply/);
  });
});

test("persistPost() keeps a post when inline replies traversal fails", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "malformedreplyauthor",
      name: "Malformed Reply Author",
      host: "remote.example",
    });
    const replies = new Collection({ totalItems: 1 });
    const malformedRepliesError = new TypeError(
      "Expected an object of any type of: " +
        "https://www.w3.org/ns/activitystreams#Object, " +
        "https://www.w3.org/ns/activitystreams#Link",
    );
    Object.defineProperty(replies, "getItems", {
      value() {
        return {
          async next(): Promise<IteratorResult<never>> {
            throw malformedRepliesError;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      },
    });
    const postIri = new URL(
      "https://remote.example/objects/malformed-inline-replies",
    );
    const post = new Note({
      id: postIri,
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Parent should survive malformed inline replies",
      replies,
    });

    const persisted = await persistPost(createFedCtx(tx), post, {
      replies: true,
      inlineRepliesThreshold: 1,
      deferLargeReplies: false,
    });

    assert.ok(persisted != null);
    assert.equal(persisted.iri, postIri.href);
    assert.equal(persisted.repliesCount, 1);
  });
});

test("persistPost() uses a public top-level Article URL as the news link", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "remotearticleauthor",
      name: "Remote Article Author",
      host: "blog.example",
    });
    const article = new Article({
      id: new URL("https://blog.example/ap/articles/self-news-link"),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      name: "Remote article title",
      summary: "Remote article summary",
      content:
        '<p>Remote article body with <a href="https://example.com/embedded">an embedded link</a>.</p>',
      url: new URL("https://blog.example/articles/self-news-link"),
    });

    const persisted = await persistPost(createFedCtx(tx), article);

    assert.ok(persisted != null);
    assert.equal(persisted.type, "Article");
    assert.ok(persisted.linkId != null);
    assert.equal(
      persisted.linkUrl,
      "https://blog.example/articles/self-news-link",
    );

    const link = await tx.query.postLinkTable.findFirst({
      where: { id: persisted.linkId },
    });
    assert.ok(link != null);
    assert.equal(link.url, "https://blog.example/articles/self-news-link");
    assert.equal(link.title, "Remote article title");
    assert.equal(link.description, "Remote article summary");
    assert.equal(link.type, "article");
    assert.equal(link.creatorId, remoteActor.id);
  });
});

test("persistPost() notifies local sharers when a remote body changes", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "remoteshareupdateauthor",
      name: "Remote Share Update Author",
      host: "remote.example",
    });
    const localSharer = await insertAccountWithActor(tx, {
      username: "remoteshareupdatesharer",
      name: "Remote Share Update Sharer",
      email: "remoteshareupdatesharer@example.com",
    });
    const remotePost = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Original remote shared body</p>",
    });
    await insertNotePost(tx, {
      account: localSharer.account,
      content: "",
      sharedPostId: remotePost.id,
    });
    const refetched = new Note({
      id: new URL(remotePost.iri),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Updated remote shared body",
    });

    await persistPost(createFedCtx(tx), refetched);

    const notification = await tx.query.notificationTable.findFirst({
      where: {
        accountId: localSharer.account.id,
        type: "shared_post_updated",
        postId: remotePost.id,
      },
    });
    assert.ok(notification != null);
    assert.deepEqual(notification.actorIds, [remoteActor.id]);
  });
});

test("persistPost() notifies pending local quoters when a remote body changes", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "remotequoteupdateauthor",
      name: "Remote Quote Update Author",
      host: "remote.example",
    });
    const localQuoter = await insertAccountWithActor(tx, {
      username: "remotequoteupdatequoter",
      name: "Remote Quote Update Quoter",
      email: "remotequoteupdatequoter@example.com",
    });
    const remotePost = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Original remote quoted body</p>",
    });
    const { post: quotePost } = await insertNotePost(tx, {
      account: localQuoter.account,
      content: "Pending quote request",
    });
    await tx.insert(quoteRequestTable).values({
      id: generateUuidV7(),
      iri: `${quotePost.iri}#quote-request`,
      quotePostId: quotePost.id,
      quotedPostId: remotePost.id,
    });
    const refetched = new Note({
      id: new URL(remotePost.iri),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Updated remote quoted body",
    });

    await persistPost(createFedCtx(tx), refetched);

    const notification = await tx.query.notificationTable.findFirst({
      where: {
        accountId: localQuoter.account.id,
        type: "quoted_post_updated",
        postId: remotePost.id,
      },
    });
    assert.ok(notification != null);
    assert.deepEqual(notification.actorIds, [remoteActor.id]);
  });
});

test("persistPost() does not notify rejected local quoters when a remote body changes", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "remoterejectedquoteauthor",
      name: "Remote Rejected Quote Author",
      host: "remote.example",
    });
    const localQuoter = await insertAccountWithActor(tx, {
      username: "remoterejectedquotequoter",
      name: "Remote Rejected Quote Quoter",
      email: "remoterejectedquotequoter@example.com",
    });
    const remotePost = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Original rejected remote quote body</p>",
    });
    const { post: quotePost } = await insertNotePost(tx, {
      account: localQuoter.account,
      content: "Rejected quote request",
    });
    await tx.insert(quoteRequestTable).values({
      id: generateUuidV7(),
      iri: `${quotePost.iri}#rejected-quote-request`,
      quotePostId: quotePost.id,
      quotedPostId: remotePost.id,
      rejected: new Date("2026-04-15T00:00:00.000Z"),
    });
    const refetched = new Note({
      id: new URL(remotePost.iri),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Updated rejected remote quote body",
    });

    await persistPost(createFedCtx(tx), refetched);

    const notification = await tx.query.notificationTable.findFirst({
      where: {
        accountId: localQuoter.account.id,
        type: "quoted_post_updated",
        postId: remotePost.id,
      },
    });
    assert.equal(notification, undefined);
  });
});

test("persistPost() does not notify local sharers when the remote body is unchanged", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "remoteunchangedauthor",
      name: "Remote Unchanged Author",
      host: "remote.example",
    });
    const localSharer = await insertAccountWithActor(tx, {
      username: "remoteunchangedsharer",
      name: "Remote Unchanged Sharer",
      email: "remoteunchangedsharer@example.com",
    });
    const remotePost = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "Unchanged remote body",
    });
    await insertNotePost(tx, {
      account: localSharer.account,
      content: "",
      sharedPostId: remotePost.id,
    });
    const refetched = new Note({
      id: new URL(remotePost.iri),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Unchanged remote body",
    });

    await persistPost(createFedCtx(tx), refetched);

    const notification = await tx.query.notificationTable.findFirst({
      where: {
        accountId: localSharer.account.id,
        type: "shared_post_updated",
        postId: remotePost.id,
      },
    });
    assert.equal(notification, undefined);
  });
});

test("persistPost() requires follower quote approvals to match the author", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "quotefollowerspolicy",
      name: "Quote Followers Policy",
      host: "remote.example",
    });
    await tx
      .update(actorTable)
      .set({ followersUrl: "https://remote.example/users/author/followers" })
      .where(eq(actorTable.id, remoteActor.id));
    const post = new Note({
      id: new URL("https://remote.example/objects/wrong-followers-policy"),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Wrong followers policy",
      interactionPolicy: new InteractionPolicy({
        canQuote: new InteractionRule({
          automaticApproval: new URL("https://remote.example/groups/followers"),
        }),
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), post);

    assert.ok(persisted != null);
    assert.equal(persisted.quotePolicy, "self");
    assert.equal(persisted.quoteRequestPolicy, null);
  });
});

test("persistPost() accepts the author's followers quote approval", async () => {
  await withRollback(async (tx) => {
    const followersUrl = "https://remote.example/users/author/followers";
    const remoteActor = await insertRemoteActor(tx, {
      username: "quoteauthorfollowers",
      name: "Quote Author Followers",
      host: "remote.example",
    });
    await tx
      .update(actorTable)
      .set({ followersUrl })
      .where(eq(actorTable.id, remoteActor.id));
    const post = new Note({
      id: new URL("https://remote.example/objects/author-followers-policy"),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Author followers policy",
      interactionPolicy: new InteractionPolicy({
        canQuote: new InteractionRule({
          automaticApproval: new URL(followersUrl),
        }),
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), post);

    assert.ok(persisted != null);
    assert.equal(persisted.quotePolicy, "followers");
    assert.equal(persisted.quoteRequestPolicy, null);
  });
});

test("persistPost() clears stale quote targets denied by policy", async () => {
  await withRollback(async (tx) => {
    const quoter = await insertRemoteActor(tx, {
      username: "stalequotequoter",
      name: "Stale Quote Quoter",
      host: "remote.example",
    });
    const quotedAuthor = await insertRemoteActor(tx, {
      username: "stalequoteauthor",
      name: "Stale Quote Author",
      host: "quoted.example",
    });
    const quotedPost = await insertRemotePost(tx, {
      actorId: quotedAuthor.id,
      contentHtml: "<p>Restricted quoted post</p>",
      quotePolicy: "self",
    });
    const existingQuote = await insertRemotePost(tx, {
      actorId: quoter.id,
      contentHtml: "<p>Previously allowed quote</p>",
      quotedPostId: quotedPost.id,
    });
    await tx
      .update(postTable)
      .set({ quotesCount: 1 })
      .where(eq(postTable.id, quotedPost.id));
    const refetchedQuote = new Note({
      id: new URL(existingQuote.iri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Previously allowed quote",
      quote: new URL(quotedPost.iri),
    });

    const persisted = await persistPost(createFedCtx(tx), refetchedQuote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: existingQuote.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    assert.equal(storedQuote.quoteAuthorizationIri, null);
    const storedQuotedPost = await tx.query.postTable.findFirst({
      where: { id: quotedPost.id },
    });
    assert.ok(storedQuotedPost != null);
    assert.equal(storedQuotedPost.quotesCount, 0);
  });
});

test("persistPost() clears stale quote target state when a remote quote is removed", async () => {
  await withRollback(async (tx) => {
    const quoter = await insertRemoteActor(tx, {
      username: "removedquotequoter",
      name: "Removed Quote Quoter",
      host: "remote.example",
    });
    const existingQuote = await insertRemotePost(tx, {
      actorId: quoter.id,
      contentHtml: "<p>Previously pending quote</p>",
    });
    await tx
      .update(postTable)
      .set({ quoteTargetState: "pending" })
      .where(eq(postTable.id, existingQuote.id));
    const refetchedQuote = new Note({
      id: new URL(existingQuote.iri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "No longer a quote",
    });

    const persisted = await persistPost(createFedCtx(tx), refetchedQuote);

    assert.ok(persisted != null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: existingQuote.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    assert.equal(storedQuote.quoteAuthorizationIri, null);
    assert.equal(storedQuote.quoteTargetState, null);
  });
});

test("persistPost() clears stale quote target state when a remote quote gains authorization", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "stateclearauthauthor",
      name: "State Clear Auth Author",
      email: "stateclearauthauthor@example.com",
    });
    const quoter = await insertRemoteActor(tx, {
      username: "stateclearauthquoter",
      name: "State Clear Auth Quoter",
      host: "remote.example",
    });
    const { post: quotedPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Restricted target that later authorizes",
      quotePolicy: "self",
    });
    const existingQuote = await insertRemotePost(tx, {
      actorId: quoter.id,
      contentHtml: "<p>Previously pending authorized quote</p>",
    });
    await tx
      .update(postTable)
      .set({ quoteTargetState: "pending" })
      .where(eq(postTable.id, existingQuote.id));
    const authorizationIri =
      "http://localhost/objects/state-clear-quote-authorization";
    await tx.insert(quoteAuthorizationTable).values({
      id: generateUuidV7(),
      iri: authorizationIri,
      quotePostIri: existingQuote.iri,
      quotedPostId: quotedPost.id,
      attributedActorId: quotedPost.actorId,
    });
    const refetchedQuote = new Note({
      id: new URL(existingQuote.iri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Authorized quote",
      quote: new URL(quotedPost.iri),
      quoteAuthorization: new QuoteAuthorization({
        id: new URL(authorizationIri),
        attribution: new URL(author.actor.iri),
        interactingObject: new URL(existingQuote.iri),
        interactionTarget: new URL(quotedPost.iri),
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), refetchedQuote);

    assert.ok(persisted != null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: existingQuote.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, quotedPost.id);
    assert.equal(storedQuote.quoteAuthorizationIri, authorizationIri);
    assert.equal(storedQuote.quoteTargetState, null);
  });
});

test("persistPost() preserves pending quote target state for a still-denied remote quote request", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "statependingauthor",
      name: "State Pending Author",
      email: "statependingauthor@example.com",
    });
    const quoter = await insertRemoteActor(tx, {
      username: "statependingquoter",
      name: "State Pending Quoter",
      host: "remote.example",
    });
    const { post: quotedPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Restricted pending target",
      quotePolicy: "self",
      quoteRequestPolicy: "everyone",
    });
    const existingQuote = await insertRemotePost(tx, {
      actorId: quoter.id,
      contentHtml: "<p>Pending quote request</p>",
    });
    await tx
      .update(postTable)
      .set({ quoteTargetState: "pending" })
      .where(eq(postTable.id, existingQuote.id));
    await tx.insert(quoteRequestTable).values({
      id: generateUuidV7(),
      iri: "https://remote.example/quote-requests/state-pending",
      quotePostId: existingQuote.id,
      quotedPostId: quotedPost.id,
    });
    const refetchedQuote = new Note({
      id: new URL(existingQuote.iri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Pending quote request",
      quote: new URL(quotedPost.iri),
    });

    const persisted = await persistPost(createFedCtx(tx), refetchedQuote);

    assert.ok(persisted != null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: existingQuote.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    assert.equal(storedQuote.quoteAuthorizationIri, null);
    assert.equal(storedQuote.quoteTargetState, "pending");
  });
});

test("persistPost() drops quote authorizations without a quote target", async () => {
  await withRollback(async (tx) => {
    const quoter = await insertRemoteActor(tx, {
      username: "danglingquoteauth",
      name: "Dangling Quote Auth",
      host: "remote.example",
    });
    const post = new Note({
      id: new URL("https://remote.example/objects/dangling-quote-auth"),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Authorization without quote",
      quoteAuthorization: new URL(
        "https://remote.example/quote-authorizations/dangling",
      ),
    });

    const persisted = await persistPost(createFedCtx(tx), post);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    assert.equal(persisted.quoteAuthorizationIri, null);
    const storedPost = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedPost != null);
    assert.equal(storedPost.quotedPostId, null);
    assert.equal(storedPost.quoteAuthorizationIri, null);
  });
});

test("persistPost() rejects remote self-quotes of direct posts", async () => {
  await withRollback(async (tx) => {
    const remoteActor = await insertRemoteActor(tx, {
      username: "directselfquote",
      name: "Direct Self Quote",
      host: "remote.example",
    });
    const quotedPost = await insertRemotePost(tx, {
      actorId: remoteActor.id,
      contentHtml: "<p>Direct remote quote target</p>",
      visibility: "direct",
      quotePolicy: "self",
    });
    const quote = new Note({
      id: new URL("https://remote.example/objects/direct-self-quote"),
      attribution: new URL(remoteActor.iri),
      to: PUBLIC_COLLECTION,
      content: "Remote self quote of direct post",
      quote: new URL(quotedPost.iri),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    const storedTarget = await tx.query.postTable.findFirst({
      where: { id: quotedPost.id },
    });
    assert.ok(storedTarget != null);
    assert.equal(storedTarget.quotesCount, 0);
  });
});

test("persistPost() rejects forged quote authorizations for local targets", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "forgedquoteauthauthor",
      name: "Forged Quote Auth Author",
      email: "forgedquoteauthauthor@example.com",
    });
    const quoter = await insertRemoteActor(tx, {
      username: "forgedquoteauthquoter",
      name: "Forged Quote Auth Quoter",
      host: "remote.example",
    });
    const { post: quotedPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Restricted local quote target",
      quotePolicy: "self",
    });
    const quoteIri =
      "https://remote.example/objects/forged-quote-authorization";
    const forgedAuthorizationIri =
      "https://remote.example/quote-authorizations/forged";
    const quote = new Note({
      id: new URL(quoteIri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Forged quote authorization",
      quote: new URL(quotedPost.iri),
      quoteAuthorization: new QuoteAuthorization({
        id: new URL(forgedAuthorizationIri),
        attribution: new URL(author.actor.iri),
        interactingObject: new URL(quoteIri),
        interactionTarget: new URL(quotedPost.iri),
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    assert.equal(persisted.quoteAuthorizationIri, null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    assert.equal(storedQuote.quoteAuthorizationIri, null);
    const storedTarget = await tx.query.postTable.findFirst({
      where: { id: quotedPost.id },
    });
    assert.ok(storedTarget != null);
    assert.equal(storedTarget.quotesCount, 0);
  });
});

async function assertLocallyIssuedQuoteAuthorization(
  authorizationOrigin: string,
  variant = "valid",
): Promise<void> {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "issuedquoteauthauthor",
      name: "Issued Quote Auth Author",
      email: "issuedquoteauthauthor@example.com",
    });
    const quoter = await insertRemoteActor(tx, {
      username: "issuedquoteauthquoter",
      name: "Issued Quote Auth Quoter",
      host: "remote.example",
    });
    const { post: quotedPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Restricted local quote target with authorization",
      quotePolicy: "self",
    });
    const quoteIri =
      "https://remote.example/objects/issued-quote-authorization";
    const authorizationIri = `${authorizationOrigin}/objects/issued-quote-authorization`;
    const otherTarget =
      variant === "wrong stored target"
        ? await insertRemotePost(tx, {
            actorId: quoter.id,
            contentHtml: "<p>Other target</p>",
          })
        : undefined;
    await tx.insert(quoteAuthorizationTable).values({
      id: generateUuidV7(),
      iri: authorizationIri,
      quotePostIri:
        variant === "wrong stored quote" ? `${quoteIri}/other` : quoteIri,
      quotedPostId: otherTarget?.id ?? quotedPost.id,
      attributedActorId:
        variant === "wrong stored author" ? quoter.id : quotedPost.actorId,
      revoked: variant === "revoked",
    });
    const quote = new Note({
      id: new URL(quoteIri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Locally issued quote authorization",
      quote: new URL(quotedPost.iri),
      quoteAuthorization: new QuoteAuthorization({
        id: new URL(authorizationIri),
        attribution: new URL(author.actor.iri),
        interactingObject: new URL(
          variant === "wrong object quote" ? `${quoteIri}/other` : quoteIri,
        ),
        interactionTarget: new URL(quotedPost.iri),
      }),
    });

    if (variant === "DB error") {
      const error = new Error("Authorization row query unavailable");
      const query = mock.method(
        tx.query.quoteAuthorizationTable,
        "findFirst",
        async () => {
          throw error;
        },
      );
      try {
        await assert.rejects(() => persistPost(createFedCtx(tx), quote), error);
      } finally {
        query.mock.restore();
      }
      return;
    }
    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    if (variant !== "valid") {
      assert.equal(persisted.quotedPost, null, variant);
      assert.equal(persisted.quoteAuthorizationIri, null, variant);
      const stored = await tx.query.quoteAuthorizationTable.findFirst({
        where: { iri: authorizationIri },
      });
      assert.equal(stored?.revoked, variant === "revoked");
      return;
    }
    assert.equal(persisted.quotedPost?.id, quotedPost.id);
    assert.equal(persisted.quoteAuthorizationIri, authorizationIri);
    const storedAuthorization =
      await tx.query.quoteAuthorizationTable.findFirst({
        where: { iri: authorizationIri },
      });
    assert.equal(storedAuthorization?.quotePostId, persisted.id);
  });
}

test("persistPost() accepts locally issued quote authorizations", () =>
  assertLocallyIssuedQuoteAuthorization("http://localhost"));

test("persistPost() accepts DB-issued authorization aliases", () =>
  assertLocallyIssuedQuoteAuthorization("https://approval.example"));

test("persistPost() rejects revoked and mismatched DB-issued authorizations and propagates DB errors", async () => {
  for (const variant of [
    "revoked",
    "wrong stored quote",
    "wrong stored target",
    "wrong stored author",
    "wrong object quote",
    "DB error",
  ]) {
    await assertLocallyIssuedQuoteAuthorization(
      "https://approval.example",
      variant,
    );
  }
});

test("persistPost() rejects redirected and ID-less remote authorizations", async () => {
  for (const variant of [
    "off-origin reference",
    "other-origin document",
    "idless document",
    "matching document",
  ]) {
    await withRollback(async (tx) => {
      const quoter = await insertRemoteActor(tx, {
        username: "redirectquotequoter",
        name: "Redirect Quote Quoter",
        host: "remote.example",
      });
      const author = await insertRemoteActor(tx, {
        username: "redirectquoteauthor",
        name: "Redirect Quote Author",
        host: "quoted.example",
      });
      const target = await insertRemotePost(tx, {
        actorId: author.id,
        contentHtml: "<p>Restricted redirect target</p>",
        quotePolicy: "self",
      });
      const quoteIri = "https://remote.example/objects/redirect-quote";
      const reference =
        variant === "off-origin reference"
          ? "https://evil.example/authorization"
          : "https://quoted.example/authorization";
      const documentUrl =
        variant === "other-origin document"
          ? "https://approval.example/authorization"
          : variant === "matching document"
            ? reference
            : "https://quoted.example/resolved-authorization";
      const authorization = new QuoteAuthorization({
        id: variant === "idless document" ? null : new URL(documentUrl),
        attribution: new URL(author.iri),
        interactingObject: new URL(quoteIri),
        interactionTarget: new URL(target.iri),
      });
      const document = await authorization.toJsonLd();
      const quote = new Note({
        id: new URL(quoteIri),
        attribution: new URL(quoter.iri),
        to: PUBLIC_COLLECTION,
        content: "Quote with redirected authorization",
        quote: new URL(target.iri),
        quoteAuthorization: new URL(reference),
      });
      const fetched: string[] = [];
      const documentLoader = async (url: string) => {
        assert.equal(url, reference);
        fetched.push(url);
        // Simulate the final URL after a redirect, so Fedify accepts the
        // document and the application's referenced-origin guard is exercised.
        return { document, documentUrl, contextUrl: null };
      };
      const fedCtx = createFedCtx(tx);
      const resolved = await new Note({
        quoteAuthorization: new URL(reference),
      }).getQuoteAuthorization({ documentLoader });
      assert.ok(resolved instanceof QuoteAuthorization, variant);

      const persisted = await persistPost(fedCtx, quote, { documentLoader });
      assert.ok(persisted != null, variant);
      assert.ok(fetched.includes(reference));
      const allowed = variant === "matching document";
      assert.equal(
        persisted.quotedPost?.id ?? null,
        allowed ? target.id : null,
        variant,
      );
      assert.equal(
        persisted.quoteAuthorizationIri,
        allowed ? reference : null,
        variant,
      );
    });
  }
});

test("persistPost() rejects remote quote authorizations from the quote origin", async () => {
  await withRollback(async (tx) => {
    const quoter = await insertRemoteActor(tx, {
      username: "forgedremoteauthquoter",
      name: "Forged Remote Auth Quoter",
      host: "remote.example",
    });
    const quotedAuthor = await insertRemoteActor(tx, {
      username: "forgedremoteauthauthor",
      name: "Forged Remote Auth Author",
      host: "quoted.example",
    });
    const quotedPost = await insertRemotePost(tx, {
      actorId: quotedAuthor.id,
      contentHtml: "<p>Restricted remote quote target</p>",
      quotePolicy: "self",
    });
    const quoteIri = "https://remote.example/objects/forged-remote-auth";
    const forgedAuthorizationIri =
      "https://remote.example/quote-authorizations/forged-remote";
    const quote = new Note({
      id: new URL(quoteIri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Forged remote quote authorization",
      quote: new URL(quotedPost.iri),
      quoteAuthorization: new QuoteAuthorization({
        id: new URL(forgedAuthorizationIri),
        attribution: new URL(quotedAuthor.iri),
        interactingObject: new URL(quoteIri),
        interactionTarget: new URL(quotedPost.iri),
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    assert.equal(persisted.quoteAuthorizationIri, null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    assert.equal(storedQuote.quoteAuthorizationIri, null);
    const storedTarget = await tx.query.postTable.findFirst({
      where: { id: quotedPost.id },
    });
    assert.ok(storedTarget != null);
    assert.equal(storedTarget.quotesCount, 0);
  });
});

test("persistPost() stores quotes of local shares against the original post", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "sharequoteauthor",
      name: "Share Quote Author",
      email: "sharequoteauthor@example.com",
    });
    const sharer = await insertAccountWithActor(tx, {
      username: "sharequotesharer",
      name: "Share Quote Sharer",
      email: "sharequotesharer@example.com",
    });
    const { post: originalPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Quotable original",
      quotePolicy: "everyone",
    });
    const { post: sharePost } = await insertNotePost(tx, {
      account: sharer.account,
      content: "Shared original",
      sharedPostId: originalPost.id,
    });
    const quoter = await insertRemoteActor(tx, {
      username: "sharequotequoter",
      name: "Share Quote Quoter",
      host: "remote.example",
    });
    const quote = new Note({
      id: new URL("https://remote.example/objects/share-wrapper-quote"),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Remote quote of share wrapper",
      quote: new URL(sharePost.iri),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost?.id, originalPost.id);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, originalPost.id);
    const storedOriginal = await tx.query.postTable.findFirst({
      where: { id: originalPost.id },
    });
    assert.ok(storedOriginal != null);
    assert.equal(storedOriginal.quotesCount, 1);
    const storedShare = await tx.query.postTable.findFirst({
      where: { id: sharePost.id },
    });
    assert.ok(storedShare != null);
    assert.equal(storedShare.quotesCount, 0);
  });
});

test("getAllowedQuoteTargetForActor() unwraps local share chains", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "allowedshareauthor",
      name: "Allowed Share Author",
      email: "allowedshareauthor@example.com",
    });
    const sharer = await insertAccountWithActor(tx, {
      username: "allowedsharesharer",
      name: "Allowed Share Sharer",
      email: "allowedsharesharer@example.com",
    });
    const quoter = await insertAccountWithActor(tx, {
      username: "allowedsharequoter",
      name: "Allowed Share Quoter",
      email: "allowedsharequoter@example.com",
    });
    const { post: originalPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Quotable original",
      quotePolicy: "everyone",
    });
    const { post: firstSharePost } = await insertNotePost(tx, {
      account: sharer.account,
      content: "First share",
      sharedPostId: originalPost.id,
    });
    const { post: secondSharePost } = await insertNotePost(tx, {
      account: sharer.account,
      content: "Second share",
      sharedPostId: firstSharePost.id,
    });

    const target = await getAllowedQuoteTargetForActor(
      createFedCtx(tx),
      quoter.actor,
      secondSharePost,
    );

    assert.equal(target?.id, originalPost.id);
  });
});

test("persistPost() does not allow local share quotes to bypass original policy", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "restrictedshareauthor",
      name: "Restricted Share Author",
      email: "restrictedshareauthor@example.com",
    });
    const sharer = await insertAccountWithActor(tx, {
      username: "restrictedsharesharer",
      name: "Restricted Share Sharer",
      email: "restrictedsharesharer@example.com",
    });
    const { post: originalPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Restricted original",
      quotePolicy: "self",
    });
    const { post: sharePost } = await insertNotePost(tx, {
      account: sharer.account,
      content: "Shared restricted original",
      sharedPostId: originalPost.id,
      quotePolicy: "everyone",
    });
    const quoter = await insertRemoteActor(tx, {
      username: "restrictedsharequoter",
      name: "Restricted Share Quoter",
      host: "remote.example",
    });
    const quote = new Note({
      id: new URL("https://remote.example/objects/restricted-share-quote"),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Remote quote of restricted share wrapper",
      quote: new URL(sharePost.iri),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    const storedOriginal = await tx.query.postTable.findFirst({
      where: { id: originalPost.id },
    });
    assert.ok(storedOriginal != null);
    assert.equal(storedOriginal.quotesCount, 0);
    const storedShare = await tx.query.postTable.findFirst({
      where: { id: sharePost.id },
    });
    assert.ok(storedShare != null);
    assert.equal(storedShare.quotesCount, 0);
  });
});

test("persistPost() rejects quotes of excessively deep local share chains", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "deepshareauthor",
      name: "Deep Share Author",
      email: "deepshareauthor@example.com",
    });
    const sharer = await insertAccountWithActor(tx, {
      username: "deepsharesharer",
      name: "Deep Share Sharer",
      email: "deepsharesharer@example.com",
    });
    const { post: originalPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Deeply shared original",
      quotePolicy: "everyone",
    });
    let sharedPostId = originalPost.id;
    for (let i = 0; i < 18; i++) {
      const { post } = await insertNotePost(tx, {
        account: sharer.account,
        content: `Deep share ${i}`,
        sharedPostId,
      });
      sharedPostId = post.id;
    }
    const deepSharePost = await tx.query.postTable.findFirst({
      where: { id: sharedPostId },
    });
    assert.ok(deepSharePost != null);
    const quoter = await insertRemoteActor(tx, {
      username: "deepsharequoter",
      name: "Deep Share Quoter",
      host: "remote.example",
    });
    const quote = new Note({
      id: new URL("https://remote.example/objects/deep-share-quote"),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Remote quote of an excessively deep share chain",
      quote: new URL(deepSharePost.iri),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
    const storedOriginal = await tx.query.postTable.findFirst({
      where: { id: originalPost.id },
    });
    assert.ok(storedOriginal != null);
    assert.equal(storedOriginal.quotesCount, 0);
  });
});

test("persistPost() drops an incoming federated quote of a censored post", async () => {
  await withRollback(async (tx) => {
    const quoter = await insertRemoteActor(tx, {
      username: "censoredquotequoter",
      name: "Censored Quote Quoter",
      host: "remote.example",
    });
    const quotedAuthor = await insertRemoteActor(tx, {
      username: "censoredquoteauthor",
      name: "Censored Quote Author",
      host: "remote.example",
    });
    const quotedPost = await insertRemotePost(tx, {
      actorId: quotedAuthor.id,
      contentHtml: "<p>Censored quoted post</p>",
    });
    // The post is publicly quotable by policy ("everyone" for a public post),
    // so only the moderation censorship can block the incoming quote.
    await tx
      .update(postTable)
      .set({ censored: new Date() })
      .where(eq(postTable.id, quotedPost.id));
    const quote = new Note({
      id: new URL("https://remote.example/objects/censored-quote"),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Quoting a censored post",
      quote: new URL(quotedPost.iri),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    assert.equal(persisted.quotedPost, null);
    const storedQuote = await tx.query.postTable.findFirst({
      where: { id: persisted.id },
    });
    assert.ok(storedQuote != null);
    assert.equal(storedQuote.quotedPostId, null);
  });
});

test("persistSharedPost() drops a federated boost of a censored post", async () => {
  await withRollback(async (tx) => {
    const booster = await insertRemoteActor(tx, {
      username: "censoredboostbooster",
      name: "Censored Boost Booster",
      host: "remote.example",
    });
    const originalAuthor = await insertRemoteActor(tx, {
      username: "censoredboostauthor",
      name: "Censored Boost Author",
      host: "remote.example",
    });
    const original = await insertRemotePost(tx, {
      actorId: originalAuthor.id,
      contentHtml: "<p>Censored boosted post</p>",
    });
    await tx
      .update(postTable)
      .set({ censored: new Date() })
      .where(eq(postTable.id, original.id));
    // Embed the (already censored) original so getObject() resolves without a
    // network fetch; persistPost() then returns the existing censored row.
    const announce = new Announce({
      id: new URL("https://remote.example/announces/censored-boost"),
      actor: new URL(booster.iri),
      to: PUBLIC_COLLECTION,
      object: new Note({
        id: new URL(original.iri),
        attribution: new URL(originalAuthor.iri),
        to: PUBLIC_COLLECTION,
        content: "Censored boosted post",
      }),
    });

    const shared = await persistSharedPost(createFedCtx(tx), announce);

    assert.equal(shared, undefined);
    const wrapper = await tx.query.postTable.findFirst({
      where: { actorId: booster.id, sharedPostId: original.id },
    });
    assert.equal(wrapper, undefined);
    const storedOriginal = await tx.query.postTable.findFirst({
      where: { id: original.id },
    });
    assert.ok(storedOriginal != null);
    assert.equal(storedOriginal.sharesCount, 0);
    // The censorship must survive the re-persist the boost triggers.
    assert.notEqual(storedOriginal.censored, null);
  });
});

test("persistSharedPost() updates an existing boost of the same post", async () => {
  await withRollback(async (tx) => {
    const booster = await insertRemoteActor(tx, {
      username: "reboostbooster",
      name: "Reboost Booster",
      host: "remote.example",
    });
    const originalAuthor = await insertRemoteActor(tx, {
      username: "reboostauthor",
      name: "Reboost Author",
      host: "remote.example",
    });
    const original = await insertRemotePost(tx, {
      actorId: originalAuthor.id,
      contentHtml: "<p>Reboosted post</p>",
      sharesCount: 1,
    });
    const existingShare = await insertRemotePost(tx, {
      actorId: booster.id,
      sharedPostId: original.id,
      contentHtml: "<p>Old boost wrapper</p>",
    });
    const announce = new Announce({
      id: new URL("https://remote.example/announces/reboost-new"),
      actor: new URL(booster.iri),
      to: PUBLIC_COLLECTION,
      object: new Note({
        id: new URL(original.iri),
        attribution: new URL(originalAuthor.iri),
        to: PUBLIC_COLLECTION,
        content: "Reboosted post",
      }),
    });

    const shared = await persistSharedPost(createFedCtx(tx), announce);

    assert.ok(shared != null);
    assert.equal(shared.id, existingShare.id);
    assert.equal(shared.iri, "https://remote.example/announces/reboost-new");
    assert.equal(shared.sharedPostId, original.id);
    const updatedShare = await tx.query.postTable.findFirst({
      where: { id: existingShare.id },
    });
    assert.ok(updatedShare != null);
    assert.equal(
      updatedShare.iri,
      "https://remote.example/announces/reboost-new",
    );
    const shares = await tx.query.postTable.findMany({
      where: { actorId: booster.id, sharedPostId: original.id },
    });
    assert.equal(shares.length, 1);
    assert.equal(shares[0].id, shared.id);
    const storedOriginal = await tx.query.postTable.findFirst({
      where: { id: original.id },
    });
    assert.ok(storedOriginal != null);
    assert.equal(storedOriginal.sharesCount, 1);
  });
});

test("persistSharedPost() reuses a boost with the same activity IRI", async () => {
  await withRollback(async (tx) => {
    const booster = await insertRemoteActor(tx, {
      username: "reusediribooster",
      name: "Reused IRI Booster",
      host: "remote.example",
    });
    const originalAuthor = await insertRemoteActor(tx, {
      username: "reusediriauthor",
      name: "Reused IRI Author",
      host: "remote.example",
    });
    const previousOriginal = await insertRemotePost(tx, {
      actorId: originalAuthor.id,
      contentHtml: "<p>Previous boosted post</p>",
      sharesCount: 1,
    });
    const currentOriginal = await insertRemotePost(tx, {
      actorId: originalAuthor.id,
      contentHtml: "<p>Current boosted post</p>",
      sharesCount: 0,
    });
    const existingShare = await insertRemotePost(tx, {
      actorId: booster.id,
      sharedPostId: previousOriginal.id,
      contentHtml: "<p>Stale boost wrapper</p>",
    });
    const announceIri = "https://remote.example/announces/reused-iri";
    await tx
      .update(postTable)
      .set({ iri: announceIri })
      .where(eq(postTable.id, existingShare.id));
    const announce = new Announce({
      id: new URL(announceIri),
      actor: new URL(booster.iri),
      to: PUBLIC_COLLECTION,
      object: new Note({
        id: new URL(currentOriginal.iri),
        attribution: new URL(originalAuthor.iri),
        to: PUBLIC_COLLECTION,
        content: "Current boosted post",
      }),
    });

    const shared = await persistSharedPost(createFedCtx(tx), announce);

    assert.ok(shared != null);
    assert.equal(shared.id, existingShare.id);
    assert.equal(shared.sharedPostId, currentOriginal.id);
    const previousAfter = await tx.query.postTable.findFirst({
      where: { id: previousOriginal.id },
    });
    const currentAfter = await tx.query.postTable.findFirst({
      where: { id: currentOriginal.id },
    });
    assert.equal(previousAfter?.sharesCount, 0);
    assert.equal(currentAfter?.sharesCount, 1);
  });
});

test("persistPost() drops an authorized quote of a censored post", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccountWithActor(tx, {
      username: "censoredauthquoteauthor",
      name: "Censored Auth Quote Author",
      email: "censoredauthquoteauthor@example.com",
    });
    const quoter = await insertRemoteActor(tx, {
      username: "censoredauthquotequoter",
      name: "Censored Auth Quote Quoter",
      host: "remote.example",
    });
    const { post: quotedPost } = await insertNotePost(tx, {
      account: author.account,
      content: "Authorized quote target later censored",
    });
    const quoteIri = "https://remote.example/objects/censored-authorized-quote";
    const authorizationIri =
      "http://localhost/objects/censored-authorized-quote-auth";
    await tx.insert(quoteAuthorizationTable).values({
      id: generateUuidV7(),
      iri: authorizationIri,
      quotePostIri: quoteIri,
      quotedPostId: quotedPost.id,
      attributedActorId: quotedPost.actorId,
    });
    // Moderators censor the target after the authorization was issued.
    await tx
      .update(postTable)
      .set({ censored: new Date() })
      .where(eq(postTable.id, quotedPost.id));
    const quote = new Note({
      id: new URL(quoteIri),
      attribution: new URL(quoter.iri),
      to: PUBLIC_COLLECTION,
      content: "Authorized quote of a censored post",
      quote: new URL(quotedPost.iri),
      quoteAuthorization: new QuoteAuthorization({
        id: new URL(authorizationIri),
        attribution: new URL(author.actor.iri),
        interactingObject: new URL(quoteIri),
        interactionTarget: new URL(quotedPost.iri),
      }),
    });

    const persisted = await persistPost(createFedCtx(tx), quote);

    assert.ok(persisted != null);
    // The valid authorization must not override the censorship.
    assert.equal(persisted.quotedPost, null);
    assert.equal(persisted.quoteAuthorizationIri, null);
  });
});

test("persistPost() preserves a linked reply target when an update omits it", async () => {
  await withRollback(async (tx) => {
    const author = await insertRemoteActor(tx, {
      username: "replywriter",
      name: "Reply writer",
      host: "remote.example",
    });
    const parent = await insertRemotePost(tx, {
      actorId: author.id,
      contentHtml: "<p>Parent</p>",
    });
    const id = new URL("https://remote.example/posts/linked-reply");
    const context = createFedCtx(tx);
    const reply = new Note({
      id,
      attribution: new URL(author.iri),
      to: PUBLIC_COLLECTION,
      content: "Reply",
      replyTarget: new URL(parent.iri),
    });

    const persisted = await persistPost(context, reply, { fetchRemote: false });
    assert.equal(persisted?.replyTargetId, parent.id);
    assert.equal(persisted?.replyTargetIri, parent.iri);

    await persistPost(
      context,
      new Note({
        id,
        attribution: new URL(author.iri),
        to: PUBLIC_COLLECTION,
        content: "Edited reply",
      }),
    );
    const updated = await tx.query.postTable.findFirst({
      where: { iri: id.href },
    });
    assert.equal(updated?.contentHtml, "Edited reply");
    assert.equal(updated?.replyTargetId, parent.id);
    assert.equal(updated?.replyTargetIri, parent.iri);
  });
});

test("linked reply target IRIs follow parent changes and survive deletion", async () => {
  await withRollback(async (tx) => {
    const author = await insertRemoteActor(tx, {
      username: "replyrelations",
      name: "Reply relations",
      host: "remote.example",
    });
    const parent = await insertRemotePost(tx, {
      actorId: author.id,
      contentHtml: "<p>Parent</p>",
    });
    const child = await insertRemotePost(tx, {
      actorId: author.id,
      contentHtml: "<p>Reply</p>",
      replyTargetId: parent.id,
    });
    assert.equal(child.replyTargetIri, parent.iri);

    for (const iri of [null, "https://remote.example/wrong-parent"]) {
      await assert.rejects(
        tx.transaction(async (savepoint) => {
          await savepoint
            .update(postTable)
            .set({ replyTargetIri: iri })
            .where(eq(postTable.id, child.id));
        }),
        (error: unknown) => {
          const cause = error instanceof Error ? error.cause : undefined;
          return (
            cause instanceof Error &&
            "constraint_name" in cause &&
            cause.constraint_name ===
              (iri == null
                ? "post_reply_target_iri_check"
                : "post_reply_target_pair_fk")
          );
        },
      );
    }

    const canonicalIri = "https://remote.example/revised-parent";
    await tx
      .update(postTable)
      .set({ iri: canonicalIri })
      .where(eq(postTable.id, parent.id));
    const linked = await tx.query.postTable.findFirst({
      where: { id: child.id },
    });
    assert.equal(linked?.replyTargetId, parent.id);
    assert.equal(linked?.replyTargetIri, canonicalIri);

    await tx.delete(postTable).where(eq(postTable.id, parent.id));
    const unlinked = await tx.query.postTable.findFirst({
      where: { id: child.id },
    });
    assert.equal(unlinked?.replyTargetId, null);
    assert.equal(unlinked?.replyTargetIri, canonicalIri);
  });
});
