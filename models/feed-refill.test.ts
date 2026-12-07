import assert from "node:assert/strict";
import test from "node:test";
import { eq, sql } from "drizzle-orm";
import {
  createFedCtx,
  insertAccountWithActor,
  insertMention,
  insertRemoteActor,
  insertRemotePost,
  withRollback,
} from "../test/postgres.ts";
import { followingTable, postTable, timelineItemTable } from "./schema.ts";
import { executeFeedRefill } from "./timeline.ts";

const execution = { signal: new AbortController().signal, attempt: 0 };

test("feed refill fills one account, honoring visibility and preserving rows", async () => {
  await withRollback(async (tx) => {
    const viewer = await insertAccountWithActor(tx, {
      username: "refillviewer",
      name: "Refill Viewer",
      email: "refillviewer@example.com",
    });
    const local = await insertAccountWithActor(tx, {
      username: "refillauthor",
      name: "Refill Author",
      email: "refillauthor@example.com",
    });
    const remote = await insertRemoteActor(tx, {
      username: "remote",
      name: "Remote",
      host: "refill.example",
    });
    const localFollow = "http://localhost/follow/refill-local";
    await tx.insert(followingTable).values([
      {
        iri: localFollow,
        followerId: viewer.actor.id,
        followeeId: local.actor.id,
        accepted: new Date(),
      },
      {
        iri: "http://localhost/follow/refill-remote",
        followerId: viewer.actor.id,
        followeeId: remote.id,
        accepted: new Date(),
      },
    ]);

    const localPost = await insertRemotePost(tx, {
      actorId: local.actor.id,
      visibility: "followers",
    });
    const remotePost = await insertRemotePost(tx, {
      actorId: remote.id,
      visibility: "unlisted",
    });
    await insertRemotePost(tx, { actorId: remote.id, visibility: "followers" });
    const direct = await insertRemotePost(tx, {
      actorId: remote.id,
      visibility: "direct",
    });
    await insertMention(tx, { postId: direct.id, actorId: viewer.actor.id });
    const reply = await insertRemotePost(tx, { actorId: remote.id });
    await tx
      .update(postTable)
      .set({ replyTargetIri: "https://refill.example/posts/parent" })
      .where(eq(postTable.id, reply.id));
    const censored = await insertRemotePost(tx, { actorId: remote.id });
    await tx
      .update(postTable)
      .set({ censored: new Date() })
      .where(eq(postTable.id, censored.id));
    await insertRemotePost(tx, {
      actorId: remote.id,
      published: new Date("2100-01-01"),
    });
    const sharedOriginal = await insertRemotePost(tx, { actorId: remote.id });
    const shareTime = new Date("2026-05-01");
    await tx.insert(timelineItemTable).values({
      accountId: viewer.account.id,
      postId: sharedOriginal.id,
      postType: sharedOriginal.type,
      lastSharerId: local.actor.id,
      sharersCount: 1,
      added: shareTime,
      appended: shareTime,
    });

    const context = createFedCtx(tx);
    const follow = { source: "follow", followIri: localFollow } as const;
    await executeFeedRefill(context, follow, execution);
    const list = () =>
      tx.query.timelineItemTable.findMany({
        where: {
          postId: { in: [localPost.id, remotePost.id, sharedOriginal.id] },
        },
      });
    assert.deepEqual(
      new Set((await list()).map(({ postId }) => postId)),
      new Set([localPost.id, sharedOriginal.id]),
    );
    const manual = {
      source: "moderator",
      accountId: viewer.account.id,
    } as const;
    await executeFeedRefill(context, manual, execution);
    await executeFeedRefill(context, manual, execution);
    const items = await tx.query.timelineItemTable.findMany({
      where: { accountId: viewer.account.id },
    });
    assert.equal(items.length, 3);
    assert.ok(
      (await list()).every(({ accountId }) => accountId === viewer.account.id),
    );
    assert.deepEqual(
      items.find(({ postId }) => postId === remotePost.id)?.added,
      remotePost.published,
    );
    const share = items.find(({ postId }) => postId === sharedOriginal.id);
    assert.equal(share?.originalAuthorId, null);
    assert.equal(share.sharersCount, 1);
    assert.deepEqual(share.appended, shareTime);

    await tx.delete(followingTable).where(eq(followingTable.iri, localFollow));
    await tx.insert(followingTable).values({
      iri: "http://localhost/follow/refill-local-again",
      followerId: viewer.actor.id,
      followeeId: local.actor.id,
      accepted: new Date(),
    });
    const afterRefollow = await insertRemotePost(tx, {
      actorId: local.actor.id,
    });
    await executeFeedRefill(context, follow, execution);
    assert.equal(
      await tx.query.timelineItemTable.findFirst({
        where: { accountId: viewer.account.id, postId: afterRefollow.id },
      }),
      undefined,
    );
  });
});

test("feed refill applies the raw window and per-author limit in publication order", async () => {
  await withRollback(async (tx) => {
    const viewer = await insertAccountWithActor(tx, {
      username: "refillwindow",
      name: "Refill Window",
      email: "refillwindow@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "windowauthor",
      name: "Window Author",
      host: "refill.example",
    });
    const iri = "http://localhost/follow/refill-window";
    await tx.insert(followingTable).values({
      iri,
      followerId: viewer.actor.id,
      followeeId: author.id,
      accepted: new Date(),
    });
    const posts = await tx.execute<{ id: string; iri: string }>(sql`
      insert into post (id, iri, type, visibility, actor_id, content_html,
                        published, updated, reply_target_iri)
      select gen_random_uuid(), 'https://refill.example/window/' || n,
             'Note', 'public', ${author.id}, 'Fixture', now() - n * interval '1 minute',
             now(), case when n between 22 and 199 then 'https://refill.example/parent' end
      from generate_series(1, 201) as revision(n)
      returning id, iri
    `);
    const byPosition = posts.toSorted(
      (a, b) =>
        Number(a.iri.split("/").at(-1)) - Number(b.iri.split("/").at(-1)),
    );
    const oldest = byPosition.at(-1)!;
    const windowEdge = byPosition.at(-2)!;
    // Make room for the 201st original if the raw window is incorrectly
    // applied after filtering out replies.
    const recent = byPosition.slice(0, 21);
    const context = createFedCtx(tx);
    const payload = { source: "follow", followIri: iri } as const;
    await executeFeedRefill(context, payload, execution);
    const list = () =>
      tx.query.timelineItemTable.findMany({
        where: { accountId: viewer.account.id },
        orderBy: { added: "desc" },
      });
    assert.deepEqual(
      (await list()).map(({ postId }) => postId),
      recent.slice(0, 20).map(({ id }) => id),
    );
    await tx.execute(sql`
      update post set reply_target_iri = 'https://refill.example/parent'
      where id = any(${`{${recent.map(({ id }) => id).join(",")}}`}::uuid[])
    `);
    await executeFeedRefill(context, payload, execution);
    const after = await list();
    assert.equal(after.length, 21);
    assert.ok(after.some(({ postId }) => postId === windowEdge.id));
    assert.ok(!after.some(({ postId }) => postId === oldest.id));
  });
});

test("moderator feed refill caps the accepted authors and total writes", async () => {
  await withRollback(async (tx) => {
    const viewer = await insertAccountWithActor(tx, {
      username: "refillmoderatorcap",
      name: "Refill Moderator Cap",
      email: "refillmoderatorcap@example.com",
    });
    const authors = await Promise.all(
      Array.from({ length: 101 }, (_, index) =>
        insertRemoteActor(tx, {
          username: `refillcap${index}`,
          name: `Refill Cap ${index}`,
          host: "refill.example",
        }),
      ),
    );
    await tx.insert(followingTable).values(
      authors.map((author, index) => ({
        iri: `http://localhost/follow/refill-cap-${index}`,
        followerId: viewer.actor.id,
        followeeId: author.id,
        accepted: new Date(Date.UTC(2026, 3, 1, 0, index)),
      })),
    );
    const published = new Date();
    const excludedAuthor = await insertRemotePost(tx, {
      actorId: authors[0].id,
      published,
    });
    const includedAuthor = await insertRemotePost(tx, {
      actorId: authors[1].id,
      published,
    });
    const authorIds = `{${authors
      .slice(-11)
      .map(({ id }) => id)
      .join(",")}}`;
    await tx.execute(sql`
      insert into post (id, iri, type, visibility, actor_id, content_html,
                        published, updated)
      select gen_random_uuid(), 'https://refill.example/cap/' || actor.id || '/' || n,
             'Note', 'public', actor.id, 'Fixture', now() - n * interval '1 minute', now()
      from unnest(${authorIds}::uuid[]) as actor(id)
      cross join generate_series(1, 20) as revision(n)
    `);
    await executeFeedRefill(
      createFedCtx(tx),
      { source: "moderator", accountId: viewer.account.id },
      execution,
    );
    const items = await tx.query.timelineItemTable.findMany({
      where: { accountId: viewer.account.id },
    });
    assert.equal(items.length, 200);
    assert.ok(items.some(({ postId }) => postId === includedAuthor.id));
    assert.ok(items.every(({ postId }) => postId !== excludedAuthor.id));
  });
});

test("feed refill uses the cursor's millisecond rounding for sub-millisecond posts", async () => {
  await withRollback(async (tx) => {
    const viewer = await insertAccountWithActor(tx, {
      username: "refillprecision",
      name: "Refill Precision",
      email: "refillprecision@example.com",
    });
    const author = await insertRemoteActor(tx, {
      username: "precisionauthor",
      name: "Precision Author",
      host: "refill.example",
    });
    const iri = "http://localhost/follow/refill-precision";
    await tx.insert(followingTable).values({
      iri,
      followerId: viewer.actor.id,
      followeeId: author.id,
      accepted: new Date(),
    });
    const newerId = "00000000-0000-7000-8000-000000000010";
    const olderId = "00000000-0000-7000-8000-000000000020";
    await tx.execute(sql`
      insert into post (id, iri, type, visibility, actor_id, content_html,
                        published, updated)
      values
        (${newerId}, 'https://refill.example/precision/newer', 'Note', 'public',
         ${author.id}, 'Newer', '2026-04-01T00:00:00.000600Z'::timestamptz, now()),
        (${olderId}, 'https://refill.example/precision/older', 'Note', 'public',
         ${author.id}, 'Older', '2026-04-01T00:00:00.000100Z'::timestamptz, now())
    `);
    await executeFeedRefill(
      createFedCtx(tx),
      { source: "follow", followIri: iri },
      execution,
    );
    const items = await tx.query.timelineItemTable.findMany({
      where: { accountId: viewer.account.id },
      orderBy: { added: "desc", postId: "desc" },
    });
    assert.deepEqual(
      items.map(({ postId }) => postId),
      [newerId, olderId],
    );
    assert.equal(items[0].added.getTime() - items[1].added.getTime(), 1);
    assert.ok(
      items.every(
        ({ added, appended }) => added.getTime() === appended.getTime(),
      ),
    );
  });
});
