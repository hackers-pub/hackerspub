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

function webFinger(
  resources: Record<string, { subject: string; aliases: string[] }>,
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
    const document = { subject: handle, aliases: [iri] };
    const persisted = await withMockFetch(
      webFinger({
        [`${WEB_HOST} ${iri}`]: document,
        [`${HANDLE_HOST} ${handle}`]: document,
      }),
      () => persistActor(fedCtx, actor, { outbox: false, featured: false }),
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
    const persisted = await withMockFetch(
      webFinger({
        [`${WEB_HOST} ${iri}`]: { subject: handle, aliases: [iri] },
        [`${HANDLE_HOST} ${handle}`]: {
          subject: handle,
          aliases: [holder.iri],
        },
      }),
      () => persistActor(fedCtx, actor, { outbox: false, featured: false }),
    );

    assert.equal(persisted?.handle, `@alice@${WEB_HOST}`);
    const kept = await tx.query.actorTable.findFirst({
      where: { id: holder.id },
    });
    assert.equal(kept?.username, "alice");
  });
});
