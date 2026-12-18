import assert from "node:assert";
import test from "node:test";
import * as vocab from "@fedify/vocab";
import { persistActor, refreshActorHandle } from "@hackerspub/models/actor";
import { runWithRequestWork } from "@hackerspub/models/request-work";
import {
  actorHandleWriteLockTable,
  actorTable,
} from "@hackerspub/models/schema";
import { configure, reset } from "@logtape/logtape";
import { DrizzleQueryError, eq, inArray } from "drizzle-orm";
import postgres from "postgres";
import { db } from "../test/database.ts";
import {
  createFedCtx,
  insertRemoteActor,
  withExclusiveTestDatabase,
  withMockFetch,
  withRollback,
} from "../test/postgres.ts";

// Public IP addresses as hosts get past Fedify's public URL check without
// DNS; the fetch mock answers for both.
const HANDLE_HOST = "1.1.1.1";
const WEB_HOST = "8.8.8.8";

interface WebFingerDocument {
  subject: string;
  aliases: string[];
  links?: { rel: string; type?: string; href?: string }[];
}

/** A WebFinger document of `handle` with an alias and a `self` link. */
function jrd(handle: string, iri: string): WebFingerDocument {
  return {
    subject: handle,
    aliases: [iri],
    links: [{ rel: "self", type: "application/activity+json", href: iri }],
  };
}

function webFinger(
  resources: Record<string, WebFingerDocument>,
): typeof globalThis.fetch {
  return (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/.well-known/webfinger") {
      const resource = url.searchParams.get("resource") ?? "";
      const document = resources[`${url.host} ${resource}`];
      if (document != null) {
        return Promise.resolve(
          Response.json(document, {
            headers: { "Content-Type": "application/jrd+json" },
          }),
        );
      }
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };
}

/**
 * Makes the context's WebFinger lookups (which the test context stubs out)
 * answer from `resources` like {@link webFinger} does.
 */
function serveWebFinger(
  fedCtx: ReturnType<typeof createFedCtx>,
  resources: Record<string, WebFingerDocument>,
): void {
  fedCtx.lookupWebFinger = (resource: string | URL) => {
    const href = resource.toString();
    const host = href.startsWith("acct:")
      ? href.substring(href.lastIndexOf("@") + 1)
      : new URL(href).host;
    return Promise.resolve(resources[`${host} ${href}`] ?? null);
  };
}

test("persistActor() takes a handle from the actor that held it before", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    // The account used to be served on its handle's host itself:
    const stale = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: HANDLE_HOST,
      iri: `https://${HANDLE_HOST}/users/alice`,
    });
    // It is now on a web domain of its own, under a new IRI:
    const iri = `https://${WEB_HOST}/ap/users/1`;
    const actor = new vocab.Person({
      id: new URL(iri),
      preferredUsername: "alice",
      name: "Alice",
      inbox: new URL(`${iri}/inbox`),
    });
    const handle = `acct:alice@${HANDLE_HOST}`;
    const document = jrd(handle, iri);
    const resources = {
      [`${WEB_HOST} ${iri}`]: document,
      [`${HANDLE_HOST} ${handle}`]: document,
    };
    serveWebFinger(fedCtx, resources);
    const persisted = await withMockFetch(webFinger(resources), () =>
      persistActor(fedCtx, actor, { outbox: false, featured: false }),
    );

    assert.equal(persisted?.iri, iri);
    assert.equal(persisted?.handle, `@alice@${HANDLE_HOST}`);
    const holders = await tx.query.actorTable.findMany({
      where: {
        username: "alice",
        OR: [{ instanceHost: HANDLE_HOST }, { handleHost: HANDLE_HOST }],
      },
    });
    assert.deepEqual(
      holders.map((a) => a.iri),
      [iri],
    );
    // The stale row is kept, not merged, under a username no server gives out:
    const renamed = await tx.query.actorTable.findFirst({
      where: { id: stale.id },
    });
    assert.equal(renamed?.iri, stale.iri);
    assert.equal(renamed?.username, `! ${stale.id}`);
  });
});

test("persistActor() takes a handle from an old IRI on the same host", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const stale = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: HANDLE_HOST,
      iri: `https://${HANDLE_HOST}/users/alice`,
    });
    const iri = `https://${HANDLE_HOST}/ap/users/1`;
    const actor = new vocab.Person({
      id: new URL(iri),
      preferredUsername: "alice",
      name: "Alice",
      inbox: new URL(`${iri}/inbox`),
    });
    // The actor's IRI has no WebFinger, but its handle's does:
    const handle = `acct:alice@${HANDLE_HOST}`;
    serveWebFinger(fedCtx, { [`${HANDLE_HOST} ${handle}`]: jrd(handle, iri) });
    const persisted = await withMockFetch(webFinger({}), () =>
      persistActor(fedCtx, actor, { outbox: false, featured: false }),
    );

    // Before, the (username, instance_host) guard returned the stale actor:
    assert.equal(persisted?.iri, iri);
    assert.equal(persisted?.handle, `@alice@${HANDLE_HOST}`);
    const renamed = await tx.query.actorTable.findFirst({
      where: { id: stale.id },
    });
    assert.equal(renamed?.username, `! ${stale.id}`);
  });
});

test("persistActor() leaves an actor whose handle is not verified alone", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const holder = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: HANDLE_HOST,
      iri: `https://${HANDLE_HOST}/users/alice`,
    });
    // An actor elsewhere claims the handle, but the handle's host does not
    // list it, so it gets a handle on its own host instead:
    const iri = `https://${WEB_HOST}/users/alice`;
    const actor = new vocab.Person({
      id: new URL(iri),
      preferredUsername: "alice",
      name: "Mallory",
      inbox: new URL(`${iri}/inbox`),
    });
    const handle = `acct:alice@${HANDLE_HOST}`;
    const resources = {
      [`${WEB_HOST} ${iri}`]: jrd(handle, iri),
      [`${HANDLE_HOST} ${handle}`]: jrd(handle, holder.iri),
    };
    serveWebFinger(fedCtx, resources);
    const persisted = await withMockFetch(webFinger(resources), () =>
      persistActor(fedCtx, actor, { outbox: false, featured: false }),
    );

    assert.equal(persisted?.handle, `@alice@${WEB_HOST}`);
    const kept = await tx.query.actorTable.findFirst({
      where: { id: holder.id },
    });
    assert.equal(kept?.username, "alice");
  });
});

test("persistActor() does not give a handle back to the actor that lost it", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const stale = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: HANDLE_HOST,
      iri: `https://${HANDLE_HOST}/users/alice`,
    });
    const iri = `https://${WEB_HOST}/ap/users/1`;
    const handle = `acct:alice@${HANDLE_HOST}`;
    const document = jrd(handle, iri);
    // The old IRI has no WebFinger any more, so the old actor's handle falls
    // back to its preferredUsername and its IRI's host:
    const resources = {
      [`${WEB_HOST} ${iri}`]: document,
      [`${HANDLE_HOST} ${handle}`]: document,
    };
    serveWebFinger(fedCtx, resources);
    const persist = (id: string) =>
      withMockFetch(webFinger(resources), () =>
        persistActor(
          fedCtx,
          new vocab.Person({
            id: new URL(id),
            preferredUsername: "alice",
            name: "Alice",
            inbox: new URL(`${id}/inbox`),
          }),
          { outbox: false, featured: false },
        ),
      );
    const current = await persist(iri);
    assert.equal(current?.handle, `@alice@${HANDLE_HOST}`);

    const old = await persist(stale.iri);

    assert.equal(old?.id, stale.id);
    assert.equal(old?.username, `! ${stale.id}`);
    const holders = await tx.query.actorTable.findMany({
      where: {
        username: "alice",
        OR: [{ instanceHost: HANDLE_HOST }, { handleHost: HANDLE_HOST }],
      },
    });
    assert.deepEqual(
      holders.map((a) => a.iri),
      [iri],
    );
  });
});

test("persistActor() keeps a new actor off a handle the handle's WebFinger does not give it", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const holder = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: HANDLE_HOST,
      iri: `https://${HANDLE_HOST}/users/alice`,
    });
    // A new IRI on the same host, but the handle still links to the holder:
    const iri = `https://${HANDLE_HOST}/ap/users/1`;
    const handle = `acct:alice@${HANDLE_HOST}`;
    serveWebFinger(fedCtx, {
      [`${HANDLE_HOST} ${handle}`]: jrd(handle, holder.iri),
    });
    const persisted = await withMockFetch(webFinger({}), () =>
      persistActor(
        fedCtx,
        new vocab.Person({
          id: new URL(iri),
          preferredUsername: "alice",
          name: "Alice",
          inbox: new URL(`${iri}/inbox`),
        }),
        { outbox: false, featured: false },
      ),
    );

    assert.equal(persisted?.iri, iri);
    assert.equal(persisted?.username, `! ${persisted?.id}`);
    const kept = await tx.query.actorTable.findFirst({
      where: { id: holder.id },
    });
    assert.equal(kept?.username, "alice");
  });
});

test("persistActor() preserves a distinct canonical handle on the same instance", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const existing = await insertRemoteActor(tx, {
      username: "alice",
      name: "Existing Alice",
      host: WEB_HOST,
      handleHost: HANDLE_HOST,
      iri: `https://${WEB_HOST}/users/existing`,
    });
    const iri = `https://${WEB_HOST}/users/incoming`;
    const incoming = `acct:alice@${WEB_HOST}`;
    const canonical = `acct:alice@${HANDLE_HOST}`;
    const resources = {
      [`${WEB_HOST} ${incoming}`]: jrd(incoming, iri),
      [`${HANDLE_HOST} ${canonical}`]: jrd(canonical, existing.iri),
    };
    serveWebFinger(fedCtx, resources);

    const persisted = await withMockFetch(webFinger(resources), () =>
      persistActor(
        fedCtx,
        new vocab.Person({
          id: new URL(iri),
          preferredUsername: "alice",
          inbox: new URL(`${iri}/inbox`),
        }),
        { outbox: false, featured: false },
      ),
    );

    assert.equal(persisted?.iri, iri);
    assert.equal(persisted?.username, `! ${persisted?.id}`);
    const kept = await tx.query.actorTable.findFirst({
      where: { id: existing.id },
    });
    assert.equal(kept?.handle, existing.handle);
  });
});

test("persistActor() keeps a claimant's separate handle when a transfer is refused", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const holder = await insertRemoteActor(tx, {
      username: "alice",
      name: "Current holder",
      host: WEB_HOST,
    });
    const claimant = await insertRemoteActor(tx, {
      username: "original",
      name: "Claimant",
      host: WEB_HOST,
      handleHost: HANDLE_HOST,
    });
    const contested = `acct:alice@${WEB_HOST}`;
    // Reverse discovery supplies the handle the claimant wants. Forward
    // WebFinger still gives that handle to the existing holder.
    const checked: string[] = [];
    fedCtx.lookupWebFinger = (resource) => {
      const handle = resource.toString();
      checked.push(handle);
      return Promise.resolve(
        handle === contested ? jrd(contested, holder.iri) : null,
      );
    };

    const updated = await withMockFetch(
      webFinger({
        [`${WEB_HOST} ${claimant.iri}`]: jrd(contested, claimant.iri),
      }),
      () =>
        persistActor(
          fedCtx,
          new vocab.Person({
            id: new URL(claimant.iri),
            preferredUsername: "alice",
            name: "Updated claimant",
            inbox: new URL(claimant.inboxUrl),
          }),
          { outbox: false, featured: false },
        ),
    );

    assert.deepEqual(checked, [contested]);
    assert.equal(updated?.id, claimant.id);
    assert.equal(updated?.handle, claimant.handle);
    assert.equal(updated?.name, "Updated claimant");
    assert.equal(
      (
        await tx.query.actorTable.findFirst({
          where: {
            username: claimant.username,
            handleHost: claimant.handleHost,
          },
        })
      )?.id,
      claimant.id,
    );
    assert.equal(
      (
        await tx.query.actorTable.findFirst({
          where: {
            username: holder.username,
            instanceHost: holder.instanceHost,
          },
        })
      )?.id,
      holder.id,
    );
  });
});

test("persistActor() keeps an existing handle during an inconclusive handoff", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const first = await insertRemoteActor(tx, {
      username: "alice",
      name: "Earlier Alice",
      host: HANDLE_HOST,
    });
    const current = await insertRemoteActor(tx, {
      username: "alice",
      name: "Current Alice",
      host: WEB_HOST,
      handleHost: HANDLE_HOST,
    });
    serveWebFinger(fedCtx, {});
    const persisted = await withMockFetch(webFinger({}), () =>
      persistActor(
        fedCtx,
        new vocab.Person({
          id: new URL(current.iri),
          preferredUsername: "alice",
          inbox: new URL(current.inboxUrl),
        }),
        { featured: false, outbox: false },
      ),
    );

    assert.equal(persisted?.handle, current.handle);
    const other = await tx.query.actorTable.findFirst({
      where: { id: first.id },
    });
    assert.equal(other?.handle, first.handle);
  });
});

test("persistActor() replaces a same-instance claimant after its own domain confirms it moved", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const previous = await insertRemoteActor(tx, {
      username: "alice",
      name: "Previous Alice",
      host: WEB_HOST,
      handleHost: HANDLE_HOST,
      iri: `https://${WEB_HOST}/users/previous`,
    });
    const iri = `https://${WEB_HOST}/users/incoming`;
    const incoming = `acct:alice@${WEB_HOST}`;
    const previousHandle = `acct:alice@${HANDLE_HOST}`;
    const resources = {
      [`${WEB_HOST} ${incoming}`]: jrd(incoming, iri),
      [`${HANDLE_HOST} ${previousHandle}`]: jrd(previousHandle, iri),
    };
    serveWebFinger(fedCtx, resources);

    const persisted = await withMockFetch(webFinger(resources), () =>
      persistActor(
        fedCtx,
        new vocab.Person({
          id: new URL(iri),
          preferredUsername: "alice",
          inbox: new URL(`${iri}/inbox`),
        }),
        { featured: false, outbox: false },
      ),
    );

    assert.equal(persisted?.handle, `@alice@${WEB_HOST}`);
    const renamed = await tx.query.actorTable.findFirst({
      where: { id: previous.id },
    });
    assert.equal(renamed?.username, `! ${previous.id}`);
  });
});

test("persistActor() rolls back a handle release when the replacement cannot be stored", async () => {
  await withExclusiveTestDatabase(async () => {
    const username = "atomic-alice";
    const oldIri = `https://${HANDLE_HOST}/users/${username}`;
    const iri = `https://${HANDLE_HOST}/ap/users/${username}`;
    const handle = `acct:${username}@${HANDLE_HOST}`;
    await db.transaction((tx) =>
      insertRemoteActor(tx, {
        username,
        name: "Alice",
        host: HANDLE_HOST,
        iri: oldIri,
      }),
    );
    try {
      const fedCtx = createFedCtx(db);
      serveWebFinger(fedCtx, {
        [`${HANDLE_HOST} ${handle}`]: jrd(handle, iri),
      });
      // PostgreSQL rejects NUL in a text column. This fails the actor write
      // after its claim has been verified and the old row has been renamed.
      await assert.rejects(
        () =>
          withMockFetch(webFinger({}), () =>
            persistActor(
              fedCtx,
              new vocab.Person({
                id: new URL(iri),
                preferredUsername: username,
                name: "Alice\u0000",
                inbox: new URL(`${iri}/inbox`),
              }),
              { outbox: false, featured: false },
            ),
          ),
        (error: unknown) =>
          error instanceof DrizzleQueryError &&
          error.cause instanceof postgres.PostgresError &&
          error.cause.code === "22021",
      );
      assert.equal(
        (await db.query.actorTable.findFirst({ where: { iri: oldIri } }))
          ?.username,
        username,
      );
    } finally {
      await db.delete(actorTable).where(inArray(actorTable.iri, [oldIri, iri]));
      await db
        .delete(actorHandleWriteLockTable)
        .where(eq(actorHandleWriteLockTable.key, `${username}@${HANDLE_HOST}`));
    }
  });
});

test("persistActor() rolls back a cancelled handoff when the caller catches the abort", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const previous = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: HANDLE_HOST,
    });
    const other = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: WEB_HOST,
      handleHost: HANDLE_HOST,
    });
    const iri = `https://${HANDLE_HOST}/ap/users/alice`;
    const handle = `acct:alice@${HANDLE_HOST}`;
    serveWebFinger(fedCtx, { [`${HANDLE_HOST} ${handle}`]: jrd(handle, iri) });
    const abort = new AbortController();
    const reason = new Error("Test cancelled the handoff");
    let releases = 0;
    await configure({
      sinks: {
        abort(record) {
          // The second release is logged after the first UPDATE succeeds.
          if (record.properties.staleIri != null && ++releases === 2) {
            abort.abort(reason);
          }
        },
        meta() {},
      },
      loggers: [
        {
          category: ["hackerspub", "models", "actor"],
          sinks: ["abort"],
          lowestLevel: "info",
        },
        { category: ["logtape", "meta"], sinks: ["meta"] },
      ],
    });
    try {
      await assert.rejects(
        () =>
          withMockFetch(webFinger({}), () =>
            runWithRequestWork(abort.signal, () =>
              persistActor(
                fedCtx,
                new vocab.Person({
                  id: new URL(iri),
                  preferredUsername: "alice",
                  inbox: new URL(`${iri}/inbox`),
                }),
                {
                  documentLoader: fedCtx.documentLoader,
                  featured: false,
                  outbox: false,
                },
              ),
            ),
          ),
        (error: unknown) =>
          error instanceof DrizzleQueryError && error.cause === reason,
      );
    } finally {
      await reset();
    }

    assert.equal(releases, 2);
    for (const holder of [previous, other]) {
      assert.equal(
        (await tx.query.actorTable.findFirst({ where: { id: holder.id } }))
          ?.handle,
        holder.handle,
      );
    }
    assert.equal(
      await tx.query.actorTable.findFirst({ where: { iri } }),
      undefined,
    );
  });
});

test("persistActor() rejects a stale snapshot when the canonical handle gained a holder", async () => {
  await withExclusiveTestDatabase(async () => {
    const username = "snapshot-alice";
    const handle = `acct:${username}@${HANDLE_HOST}`;
    const firstIri = `https://${HANDLE_HOST}/users/${username}`;
    const secondIri = `https://${WEB_HOST}/users/${username}`;
    const document = {
      ...jrd(handle, firstIri),
      aliases: [firstIri, secondIri],
    };
    const resources = {
      [`${HANDLE_HOST} ${handle}`]: document,
      [`${WEB_HOST} ${secondIri}`]: document,
    };
    const persist = (ctx: ReturnType<typeof createFedCtx>, iri: string) => {
      serveWebFinger(ctx, resources);
      return persistActor(
        ctx,
        new vocab.Person({
          id: new URL(iri),
          preferredUsername: username,
          inbox: new URL(`${iri}/inbox`),
        }),
        { featured: false, outbox: false },
      );
    };
    try {
      await withMockFetch(webFinger(resources), async () => {
        await db.transaction(
          async (tx) => {
            // Establish a snapshot before the first actor acquires the
            // handle. Its write commits through the root DB connection.
            await tx.query.actorTable.findFirst({
              where: { iri: firstIri },
            });
            assert.equal(
              (await persist(createFedCtx(db), firstIri))?.handle,
              `@${username}@${HANDLE_HOST}`,
            );
            // The savepoint reports the conflict while leaving the
            // parent transaction usable by the caller.
            await assert.rejects(
              () => persist(createFedCtx(tx), secondIri),
              (error: unknown) =>
                error instanceof DrizzleQueryError &&
                error.cause instanceof postgres.PostgresError &&
                error.cause.code === "40001",
            );
          },
          { isolationLevel: "repeatable read" },
        );
      });
      const holders = await db.query.actorTable.findMany({
        where: { username, handleHost: HANDLE_HOST },
      });
      assert.deepEqual(
        holders.map(({ iri }) => iri),
        [firstIri],
      );
    } finally {
      await db
        .delete(actorTable)
        .where(inArray(actorTable.iri, [firstIri, secondIri]));
      await db
        .delete(actorHandleWriteLockTable)
        .where(
          inArray(actorHandleWriteLockTable.key, [
            `${username}@${HANDLE_HOST}`,
            `${username}@${WEB_HOST}`,
          ]),
        );
    }
  });
});

test("persistActor() serializes handle claims within the same transaction", async () => {
  await withRollback(async (tx) => {
    const fedCtx = createFedCtx(tx);
    const firstIri = `https://${HANDLE_HOST}/users/alice`;
    const secondIri = `https://${WEB_HOST}/users/alice`;
    const handle = `acct:alice@${HANDLE_HOST}`;
    const document = {
      ...jrd(handle, firstIri),
      aliases: [firstIri, secondIri],
    };
    const resources = {
      [`${HANDLE_HOST} ${handle}`]: document,
      [`${WEB_HOST} ${secondIri}`]: document,
    };
    serveWebFinger(fedCtx, resources);

    await withMockFetch(webFinger(resources), () =>
      Promise.all(
        [firstIri, secondIri].map((iri) =>
          persistActor(
            fedCtx,
            new vocab.Person({
              id: new URL(iri),
              preferredUsername: "alice",
              inbox: new URL(`${iri}/inbox`),
            }),
            { featured: false, outbox: false },
          ),
        ),
      ),
    );

    const holders = await tx.query.actorTable.findMany({
      where: { username: "alice", handleHost: HANDLE_HOST },
    });
    assert.equal(holders.length, 1);
  });
});

test("persistActor() preserves a holder installed during an earlier WebFinger lookup", async () => {
  await withExclusiveTestDatabase(async () => {
    const username = "handoff-race";
    const handle = `acct:${username}@${HANDLE_HOST}`;
    const oldIri = `https://${HANDLE_HOST}/old/${username}`;
    const firstIri = `https://${HANDLE_HOST}/first/${username}`;
    const newerIri = `https://${HANDLE_HOST}/newer/${username}`;
    const lookupStarted = Promise.withResolvers<void>();
    const finishLookup = Promise.withResolvers<void>();
    const earlier = createFedCtx(db);
    earlier.lookupWebFinger = async (resource) => {
      assert.equal(resource.toString(), handle);
      lookupStarted.resolve();
      await finishLookup.promise;
      return jrd(handle, firstIri);
    };
    const later = createFedCtx(db);
    serveWebFinger(later, {
      [`${HANDLE_HOST} ${handle}`]: jrd(handle, newerIri),
    });
    const persist = (ctx: typeof earlier, iri: string) =>
      persistActor(
        ctx,
        new vocab.Person({
          id: new URL(iri),
          preferredUsername: username,
          inbox: new URL(`${iri}/inbox`),
        }),
        { outbox: false, featured: false },
      );
    try {
      await db.transaction((tx) =>
        insertRemoteActor(tx, {
          username,
          name: "Alice",
          host: HANDLE_HOST,
          iri: oldIri,
        }),
      );
      await withMockFetch(webFinger({}), async () => {
        const pending = persist(earlier, firstIri);
        try {
          await Promise.race([lookupStarted.promise, pending]);
          assert.equal(
            (await persist(later, newerIri))?.handle,
            `@${username}@${HANDLE_HOST}`,
          );
        } finally {
          finishLookup.resolve();
          await pending;
        }
      });
      const holder = await db.query.actorTable.findFirst({
        where: { username, handleHost: HANDLE_HOST },
      });
      assert.equal(holder?.iri, newerIri);
    } finally {
      await db
        .delete(actorTable)
        .where(inArray(actorTable.iri, [oldIri, firstIri, newerIri]));
      await db
        .delete(actorHandleWriteLockTable)
        .where(eq(actorHandleWriteLockTable.key, `${username}@${HANDLE_HOST}`));
    }
  });
});

test("refreshActorHandle() throttles only the handle assignment it checked", async () => {
  await withRollback(async (tx) => {
    const actor = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: HANDLE_HOST,
    });
    const checks: string[] = [];
    const afterCommit: Array<() => void | Promise<void>> = [];
    const ctx = { ...createFedCtx(tx), afterCommit };
    ctx.lookupWebFinger = async (resource) => {
      checks.push(resource.toString());
      if (checks.length === 1) {
        await tx
          .update(actorTable)
          .set({ username: "new-alice" })
          .where(eq(actorTable.id, actor.id));
      }
      return null;
    };
    assert.equal(await refreshActorHandle(ctx, actor.id), null);
    for (const task of afterCommit.splice(0)) await task();
    assert.equal(await refreshActorHandle(ctx, actor.id), null);
    for (const task of afterCommit.splice(0)) await task();
    assert.equal(await refreshActorHandle(ctx, actor.id), null);
    assert.deepEqual(checks, [
      `acct:alice@${HANDLE_HOST}`,
      `acct:new-alice@${HANDLE_HOST}`,
    ]);
  });
});
