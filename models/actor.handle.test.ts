import assert from "node:assert";
import test from "node:test";
import * as vocab from "@fedify/vocab";
import { persistActor } from "@hackerspub/models/actor";
import {
  createFedCtx,
  insertRemoteActor,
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
