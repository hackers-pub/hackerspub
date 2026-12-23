import type { Transaction } from "@hackerspub/models/db";
import {
  articleContentTable,
  articleSourceTable,
  blockingTable,
  followingTable,
  organizationMembershipTable,
  pollOptionTable,
  pollTable,
  postMediumTable,
  postTable,
  reactionTable,
} from "@hackerspub/models/schema";
import { generateUuidV7, type Uuid } from "@hackerspub/models/uuid";
import { encodeGlobalID } from "@pothos/plugin-relay";
import { and, eq } from "drizzle-orm";
import { execute, parse } from "graphql";
import assert from "node:assert";
import test from "node:test";
import type { UserContext } from "./builder.ts";
import { schema } from "./mod.ts";
import {
  insertAccountWithActor,
  insertMention,
  insertNotePost,
  insertRemoteActor,
  insertRemotePost,
  makeGuestContext,
  makeUserContext,
  withRollback,
} from "../test/postgres.ts";

const nodeQuery = parse(`
  query($id: ID!) {
    node(id: $id) {
      ... on Post { content }
      ... on Reaction { post { content } }
    }
  }
`);

const nodesQuery = parse(`
  query($ids: [ID!]!) { nodes(ids: $ids) { ... on Post { uuid } } }
`);

type InsertedAccount = Awaited<ReturnType<typeof insertAccountWithActor>>;

function insertAccount(
  tx: Transaction,
  username: string,
  kind: "personal" | "organization" = "personal",
): Promise<InsertedAccount> {
  return insertAccountWithActor(tx, {
    username,
    name: username,
    email: `${username}@example.com`,
    kind,
    type: kind === "organization" ? "Organization" : "Person",
  });
}

async function insertFollow(
  tx: Transaction,
  followerId: Uuid,
  followeeId: Uuid,
  accepted: Date | null = new Date(),
): Promise<void> {
  await tx.insert(followingTable).values({
    iri: `https://example.com/following/${followerId}/${followeeId}`,
    followerId,
    followeeId,
    accepted,
  });
}

async function loadNode(contextValue: UserContext, id: string) {
  const result = await execute({
    schema,
    document: nodeQuery,
    variableValues: { id },
    contextValue,
    onError: "NO_PROPAGATE",
  });
  assert.equal(result.errors, undefined);
  return (result.data as any).node;
}

async function loadNodes(contextValue: UserContext, ids: string[]) {
  const result = await execute({
    schema,
    document: nodesQuery,
    variableValues: { ids },
    contextValue,
    onError: "NO_PROPAGATE",
  });
  assert.equal(result.errors, undefined);
  return (result.data as any).nodes.map(
    (node: { uuid: Uuid } | null) => node?.uuid ?? null,
  );
}

test("node and nodes return a post only to its audience", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccount(tx, "nodeauthor");
    const follower = await insertAccount(tx, "nodefollower");
    const pending = await insertAccount(tx, "nodepending");
    const mentioned = await insertAccount(tx, "nodementioned");
    const stranger = await insertAccount(tx, "nodestranger");
    const blocked = await insertAccount(tx, "nodeblocked");
    const moderator = await insertAccount(tx, "nodemoderator");
    moderator.account.moderator = true;
    await insertFollow(tx, follower.actor.id, author.actor.id);
    await insertFollow(tx, pending.actor.id, author.actor.id, null);
    // A leftover follow must not outweigh the block.
    await insertFollow(tx, blocked.actor.id, author.actor.id);
    await tx.insert(blockingTable).values({
      id: generateUuidV7(),
      iri: `https://example.com/blocks/${blocked.actor.id}`,
      blockerId: author.actor.id,
      blockeeId: blocked.actor.id,
    });

    const viewers = {
      guest: () => makeGuestContext(tx),
      stranger: () => makeUserContext(tx, stranger.account),
      moderator: () => makeUserContext(tx, moderator.account),
      pending: () => makeUserContext(tx, pending.account),
      blocked: () => makeUserContext(tx, blocked.account),
      follower: () => makeUserContext(tx, follower.account),
      mentioned: () => makeUserContext(tx, mentioned.account),
      author: () => makeUserContext(tx, author.account),
    };
    const unblocked = Object.keys(viewers).filter((name) => name !== "blocked");
    const audiences = {
      public: unblocked,
      unlisted: unblocked,
      followers: ["follower", "mentioned", "author"],
      direct: ["mentioned", "author"],
      none: ["author"],
    };

    const posts: { id: string; uuid: Uuid; audience: string[] }[] = [];
    for (const [visibility, audience] of Object.entries(audiences)) {
      for (const type of ["Note", "Article", "Question"] as const) {
        const { post } = await insertNotePost(tx, {
          account: author.account,
          visibility: visibility as keyof typeof audiences,
        });
        await tx
          .update(postTable)
          // Articles must not have a note source.
          .set(type === "Article" ? { type, noteSourceId: null } : { type })
          .where(eq(postTable.id, post.id));
        await insertMention(tx, {
          postId: post.id,
          actorId: mentioned.actor.id,
        });
        posts.push({
          id: encodeGlobalID(type, post.id),
          uuid: post.id,
          audience,
        });
      }
    }

    for (const [name, makeContext] of Object.entries(viewers)) {
      const expected = posts.map((post) =>
        post.audience.includes(name) ? post.uuid : null,
      );
      assert.deepStrictEqual(
        await loadNodes(
          makeContext(),
          posts.map((post) => post.id),
        ),
        expected,
        `nodes as ${name}`,
      );
      for (const [index, post] of posts.entries()) {
        const node = await loadNode(makeContext(), post.id);
        assert.equal(node != null, expected[index] != null, `node as ${name}`);
      }
    }
  });
});

test("node lets accepted members load what their organization can see", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccount(tx, "nodeorgauthor");
    const organization = await insertAccount(tx, "nodeorg", "organization");
    const member = await insertAccount(tx, "nodeorgmember");
    const invitee = await insertAccount(tx, "nodeorginvitee");
    await insertFollow(tx, organization.actor.id, author.actor.id);
    await tx.insert(organizationMembershipTable).values([
      {
        organizationAccountId: organization.account.id,
        memberAccountId: member.account.id,
        role: "member",
        accepted: new Date(),
      },
      {
        organizationAccountId: organization.account.id,
        memberAccountId: invitee.account.id,
        role: "member",
        accepted: null,
      },
    ]);
    const { post } = await insertNotePost(tx, {
      account: author.account,
      visibility: "followers",
    });
    const id = encodeGlobalID("Note", post.id);

    assert.ok(await loadNode(makeUserContext(tx, member.account), id));
    assert.equal(
      await loadNode(makeUserContext(tx, invitee.account), id),
      null,
    );

    await tx
      .delete(organizationMembershipTable)
      .where(
        and(
          eq(
            organizationMembershipTable.organizationAccountId,
            organization.account.id,
          ),
          eq(organizationMembershipTable.memberAccountId, member.account.id),
        ),
      );
    assert.equal(await loadNode(makeUserContext(tx, member.account), id), null);
  });
});

test("node does not expose a private post through its reactions", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccount(tx, "nodereactauthor");
    const follower = await insertAccount(tx, "nodereactfollower");
    await insertFollow(tx, follower.actor.id, author.actor.id);
    const ids: Record<string, string> = {};
    for (const visibility of ["public", "followers"] as const) {
      const { post } = await insertNotePost(tx, {
        account: author.account,
        visibility,
      });
      const iri = `https://remote.example/users/liker#likes/${visibility}`;
      await tx.insert(reactionTable).values({
        iri,
        postId: post.id,
        actorId: follower.actor.id,
        emoji: "❤️",
      });
      ids[visibility] = encodeGlobalID("Reaction", iri);
    }

    assert.ok(await loadNode(makeGuestContext(tx), ids.public));
    assert.equal(await loadNode(makeGuestContext(tx), ids.followers), null);
    assert.ok(
      await loadNode(makeUserContext(tx, follower.account), ids.followers),
    );
    // A missing reaction looks the same as a hidden one:
    assert.equal(
      await loadNode(
        makeGuestContext(tx),
        encodeGlobalID("Reaction", "https://remote.example/missing"),
      ),
      null,
    );
  });
});

test("nodes keeps visible items next to hidden and missing posts", async () => {
  await withRollback(async (tx) => {
    const remote = await insertRemoteActor(tx, {
      username: "nodesremote",
      name: "Nodes Remote",
      host: "remote.example",
    });
    const visible = await insertRemotePost(tx, { actorId: remote.id });
    const hidden = await insertRemotePost(tx, {
      actorId: remote.id,
      visibility: "followers",
    });
    const ids = [visible.id, hidden.id, generateUuidV7(), visible.id];
    assert.deepStrictEqual(
      await loadNodes(
        makeGuestContext(tx),
        ids.map((id) => encodeGlobalID("Note", id)),
      ),
      [visible.id, null, null, visible.id],
    );
  });
});

// Pothos currently cannot load these types by ID for anyone, so `node` has no
// audience check for them.  If this fails after an upgrade, add one: their IDs
// can be derived from the ID of the post or the article source.
test("node does not expose parts of a private post", async () => {
  await withRollback(async (tx) => {
    const author = await insertAccount(tx, "nodepartsauthor");
    const { post } = await insertNotePost(tx, {
      account: author.account,
      visibility: "followers",
    });
    const sourceId = generateUuidV7();
    const published = new Date("2026-04-15T00:00:00.000Z");
    await tx
      .update(postTable)
      .set({ type: "Question" })
      .where(eq(postTable.id, post.id));
    await tx.insert(pollTable).values({
      postId: post.id,
      multiple: false,
      votersCount: 0,
      ends: new Date("2099-01-01T00:00:00.000Z"),
    });
    await tx.insert(pollOptionTable).values([
      { postId: post.id, index: 0, title: "SECRET option", votesCount: 0 },
      { postId: post.id, index: 1, title: "SECRET other", votesCount: 0 },
    ]);
    await tx.insert(postMediumTable).values({
      postId: post.id,
      index: 0,
      type: "image/png",
      url: "https://example.com/SECRET.png",
    });
    await tx.insert(articleSourceTable).values({
      id: sourceId,
      accountId: author.account.id,
      publishedYear: 2026,
      slug: "node-parts",
      published,
      updated: published,
    });
    await tx.insert(articleContentTable).values({
      sourceId,
      language: "en",
      title: "SECRET title",
      content: "SECRET content",
      published,
      updated: published,
    });
    const { post: article } = await insertNotePost(tx, {
      account: author.account,
      visibility: "followers",
    });
    await tx
      .update(postTable)
      .set({ type: "Article", noteSourceId: null, articleSourceId: sourceId })
      .where(eq(postTable.id, article.id));
    for (const id of [
      encodeGlobalID("Poll", post.id),
      encodeGlobalID("PostMedium", JSON.stringify([post.id, 0])),
      encodeGlobalID("ArticleContent", JSON.stringify([sourceId, "en"])),
    ]) {
      const result = await execute({
        schema,
        document: parse(`query($id: ID!) { node(id: $id) {
          ... on Poll { options { title } }
          ... on PostMedium { url }
          ... on ArticleContent { title content }
        } }`),
        variableValues: { id },
        contextValue: makeGuestContext(tx),
        onError: "NO_PROPAGATE",
      });
      // Only the known loader failure may explain a `null`; any other error
      // would hide a broken fixture or query.
      for (const error of result.errors ?? []) {
        assert.match(
          error.message,
          /^Primary key column \w+ not found on \w+Table$/,
        );
      }
      assert.strictEqual(result.data?.node, null);
    }
  });
});
