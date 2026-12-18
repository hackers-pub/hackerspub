import assert from "node:assert";
import test from "node:test";
import * as vocab from "@fedify/vocab";
import { persistActor } from "@hackerspub/models/actor";
import { execute, parse } from "graphql";
import { schema } from "./mod.ts";
import {
  createFedCtx,
  insertAccountWithActor,
  insertRemoteActor,
  insertRemotePost,
  makeGuestContext,
  makeUserContext,
  toPlainJson,
  withMockFetch,
  withRollback,
} from "../test/postgres.ts";

// Public IP addresses as hosts get past Fedify's public URL check without
// DNS; the fetch mock answers for both.
const HANDLE_HOST = "1.1.1.1";
const WEB_HOST = "8.8.8.8";
const OLD_IRI = `https://${HANDLE_HOST}/users/alice`;
const NEW_IRI = `https://${WEB_HOST}/ap/users/1`;
const HANDLE = `acct:alice@${HANDLE_HOST}`;

const actorByHandleQuery = parse(`
  query ActorByHandle($handle: String!) {
    actorByHandle(handle: $handle) {
      iri
      handle
    }
  }
`);

const actorByHandleWithPostsQuery = parse(`
  query ActorByHandleWithPosts($handle: String!) {
    actorByHandle(handle: $handle) {
      iri
      latestPostUpdated
    }
  }
`);

const searchObjectQuery = parse(`
  query SearchObject($query: String!) {
    searchObject(query: $query) {
      ... on SearchedObject {
        url
      }
    }
  }
`);

/**
 * Sets up #468: only the old actor of `@alice@1.1.1.1` is in the database,
 * while the handle's WebFinger now links to a new IRI on another host.
 */
async function setUp(
  tx: Parameters<Parameters<typeof withRollback>[0]>[0],
  {
    confirmsHandoff = true,
    reverseHandle,
    previousHost = HANDLE_HOST,
  }: {
    confirmsHandoff?: boolean;
    reverseHandle?: string;
    previousHost?: string;
  } = {},
) {
  const previousIri = `https://${previousHost}/users/alice`;
  await insertRemoteActor(tx, {
    username: "alice",
    name: "Alice",
    host: previousHost,
    handleHost: HANDLE_HOST,
    iri: previousIri,
  });
  const lookups: string[] = [];
  const fedCtx = createFedCtx(tx, {
    lookupObject(uri) {
      lookups.push(uri.toString());
      return Promise.resolve(
        uri.toString() === NEW_IRI
          ? new vocab.Person({
              id: new URL(NEW_IRI),
              preferredUsername: "alice",
              name: "Alice",
              inbox: new URL(`${NEW_IRI}/inbox`),
              aliases: confirmsHandoff ? [new URL(previousIri)] : [],
            })
          : null,
      );
    },
  });
  const document = {
    subject: HANDLE,
    aliases: [NEW_IRI],
    links: [{ rel: "self", type: "application/activity+json", href: NEW_IRI }],
  };
  fedCtx.lookupWebFinger = (resource: string | URL) => {
    lookups.push(resource.toString());
    return Promise.resolve(resource.toString() === HANDLE ? document : null);
  };
  // Fedify's getActorHandle() fetches WebFinger on its own:
  const fetch: typeof globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const resource = url.searchParams.get("resource");
    // By default, the handle has WebFinger but the new IRI has no JRD.
    let jrd = resource === HANDLE ? document : null;
    if (resource === NEW_IRI && reverseHandle != null) {
      jrd = { ...document, subject: reverseHandle };
    }
    if (url.pathname === "/.well-known/webfinger" && jrd != null) {
      return Promise.resolve(
        Response.json(jrd, {
          headers: { "Content-Type": "application/jrd+json" },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };
  const viewer = await insertAccountWithActor(tx, {
    username: "handleviewer",
    name: "Handle Viewer",
    email: "handleviewer@example.com",
  });
  return { fedCtx, fetch, lookups, viewer };
}

test("actorByHandle finds the actor a cached handle has moved to", async () => {
  await withRollback(async (tx) => {
    const { fedCtx, fetch, viewer } = await setUp(tx);
    const run = () =>
      withMockFetch(
        fetch,
        async () =>
          await execute({
            schema,
            document: actorByHandleQuery,
            variableValues: { handle: `@alice@${HANDLE_HOST}` },
            contextValue: makeUserContext(tx, viewer.account, { fedCtx }),
            onError: "NO_PROPAGATE",
          }),
      );

    const result = await run();

    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), {
      actorByHandle: { iri: NEW_IRI, handle: `@alice@${HANDLE_HOST}` },
    });
    // The database now gives the handle to the new actor:
    const again = await run();
    assert.deepEqual(toPlainJson(again.data), toPlainJson(result.data));
    // An ordinary actor write (e.g., from the federation inbox) still has
    // no IRI WebFinger response and must retain the forward-verified handle.
    const replacement = await fedCtx.lookupObject(NEW_IRI);
    assert.ok(vocab.isActor(replacement));
    const persisted = await withMockFetch(fetch, () =>
      persistActor(fedCtx, replacement, { featured: false, outbox: false }),
    );
    assert.equal(persisted?.handle, `@alice@${HANDLE_HOST}`);

    const lookupWebFinger = fedCtx.lookupWebFinger;
    fedCtx.lookupWebFinger = () => Promise.resolve(null);
    const duringOutage = await withMockFetch(fetch, () =>
      persistActor(fedCtx, replacement, { featured: false, outbox: false }),
    );
    assert.equal(duringOutage?.handle, `@alice@${HANDLE_HOST}`);
    fedCtx.lookupWebFinger = lookupWebFinger;

    // A handle advertised by reverse discovery takes precedence, even if
    // the former forward handle continues to resolve as an alias.
    const fetchWithCanonicalHandle: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.searchParams.get("resource") !== NEW_IRI)
        return fetch(input, init);
      return Promise.resolve(
        Response.json(
          { subject: `acct:alice@${WEB_HOST}`, aliases: [NEW_IRI] },
          { headers: { "Content-Type": "application/jrd+json" } },
        ),
      );
    };
    const renamed = await withMockFetch(fetchWithCanonicalHandle, () =>
      persistActor(fedCtx, replacement, { featured: false, outbox: false }),
    );
    assert.equal(renamed?.handle, `@alice@${WEB_HOST}`);
  });
});

test("a cached instance alias does not follow a canonical handle handoff", async () => {
  await withRollback(async (tx) => {
    const previousHost = "9.9.9.9";
    const { fedCtx, fetch, lookups, viewer } = await setUp(tx, {
      previousHost,
    });
    const alias = `@alice@${previousHost}`;
    const canonical = `@alice@${HANDLE_HOST}`;
    const contextValue = makeUserContext(tx, viewer.account, { fedCtx });
    const lookup = (handle: string) =>
      execute({
        schema,
        document: actorByHandleQuery,
        variableValues: { handle },
        contextValue,
        onError: "NO_PROPAGATE",
      });
    await withMockFetch(fetch, async () => {
      const byAlias = await lookup(alias);
      assert.equal(byAlias.errors, undefined);
      assert.deepEqual(toPlainJson(byAlias.data), {
        actorByHandle: {
          iri: `https://${previousHost}/users/alice`,
          handle: canonical,
        },
      });
      const search = await execute({
        schema,
        document: searchObjectQuery,
        variableValues: { query: alias },
        contextValue,
        onError: "NO_PROPAGATE",
      });
      assert.equal(search.errors, undefined);
      assert.deepEqual(toPlainJson(search.data), {
        searchObject: { url: `/${alias}` },
      });
      assert.deepEqual(lookups, []);
      const byCanonical = await lookup(canonical);
      assert.equal(byCanonical.errors, undefined);
      assert.deepEqual(toPlainJson(byCanonical.data), {
        actorByHandle: { iri: NEW_IRI, handle: canonical },
      });
    });
  });
});

test("actorByHandle loads the requested relations of the actor a handle moved to", async () => {
  await withRollback(async (tx) => {
    const { fedCtx, fetch, viewer } = await setUp(tx);
    // The new actor is already stored without the handle (e.g., its claim
    // was not confirmed before), along with a post:
    const current = await insertRemoteActor(tx, {
      username: "unconfirmed",
      name: "Alice",
      host: WEB_HOST,
      iri: NEW_IRI,
    });
    const updated = new Date("2026-05-01T00:00:00.000Z");
    await insertRemotePost(tx, { actorId: current.id, updated });

    const result = await withMockFetch(
      fetch,
      async () =>
        await execute({
          schema,
          document: actorByHandleWithPostsQuery,
          variableValues: { handle: `@alice@${HANDLE_HOST}` },
          contextValue: makeUserContext(tx, viewer.account, { fedCtx }),
          onError: "NO_PROPAGATE",
        }),
    );

    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), {
      actorByHandle: { iri: NEW_IRI, latestPostUpdated: updated.toISOString() },
    });
  });
});

test("actorByHandle does not re-check a cached handle for guests", async () => {
  await withRollback(async (tx) => {
    const { fedCtx, lookups } = await setUp(tx);
    const result = await execute({
      schema,
      document: actorByHandleQuery,
      variableValues: { handle: `@alice@${HANDLE_HOST}` },
      contextValue: makeGuestContext(tx, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), {
      actorByHandle: { iri: OLD_IRI, handle: `@alice@${HANDLE_HOST}` },
    });
    assert.deepEqual(lookups, []);
  });
});

test("actorByHandle keeps the cached holder if a different domain cannot confirm the handoff", async () => {
  await withRollback(async (tx) => {
    const { fedCtx, fetch, viewer } = await setUp(tx, {
      confirmsHandoff: false,
    });
    const replacement = await insertRemoteActor(tx, {
      username: "alice",
      name: "Alice",
      host: WEB_HOST,
      iri: NEW_IRI,
    });
    const result = await withMockFetch(
      fetch,
      async () =>
        await execute({
          schema,
          document: actorByHandleQuery,
          variableValues: { handle: `@alice@${HANDLE_HOST}` },
          contextValue: makeUserContext(tx, viewer.account, { fedCtx }),
          onError: "NO_PROPAGATE",
        }),
    );

    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), {
      actorByHandle: { iri: OLD_IRI, handle: `@alice@${HANDLE_HOST}` },
    });
    assert.equal(
      (await tx.query.actorTable.findFirst({ where: { id: replacement.id } }))
        ?.handle,
      replacement.handle,
    );
  });
});

for (const { name, reverseHandle, confirmsHandoff, expectedIri } of [
  {
    name: "accepts an agreeing reverse handle from the receiving actor",
    reverseHandle: HANDLE,
    confirmsHandoff: false,
    expectedIri: NEW_IRI,
  },
  {
    name: "keeps the previous holder if reverse discovery gives another handle",
    reverseHandle: `acct:alice@${WEB_HOST}`,
    // The alias would suffice if reverse discovery returned no handle.
    confirmsHandoff: true,
    expectedIri: OLD_IRI,
  },
]) {
  test(`actorByHandle ${name}`, async () => {
    await withRollback(async (tx) => {
      const { fedCtx, fetch, viewer } = await setUp(tx, {
        confirmsHandoff,
        reverseHandle,
      });
      const result = await withMockFetch(
        fetch,
        async () =>
          await execute({
            schema,
            document: actorByHandleQuery,
            variableValues: { handle: `@alice@${HANDLE_HOST}` },
            contextValue: makeUserContext(tx, viewer.account, { fedCtx }),
            onError: "NO_PROPAGATE",
          }),
      );

      assert.equal(result.errors, undefined);
      assert.deepEqual(toPlainJson(result.data), {
        actorByHandle: { iri: expectedIri, handle: `@alice@${HANDLE_HOST}` },
      });
    });
  });
}

test("searchObject finds the actor a cached handle has moved to", async () => {
  await withRollback(async (tx) => {
    const { fedCtx, fetch, viewer } = await setUp(tx);
    const result = await withMockFetch(
      fetch,
      async () =>
        await execute({
          schema,
          document: searchObjectQuery,
          variableValues: { query: `@alice@${HANDLE_HOST}` },
          contextValue: makeUserContext(tx, viewer.account, { fedCtx }),
          onError: "NO_PROPAGATE",
        }),
    );

    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), {
      searchObject: { url: `/@alice@${HANDLE_HOST}` },
    });
    const holder = await tx.query.actorTable.findFirst({
      where: { username: "alice", handleHost: HANDLE_HOST },
    });
    assert.equal(holder?.iri, NEW_IRI);
  });
});

test("searchObject keeps the cached profile when WebFinger still points to it", async () => {
  await withRollback(async (tx) => {
    const { fedCtx, lookups, viewer } = await setUp(tx);
    fedCtx.lookupWebFinger = (resource) => {
      lookups.push(resource.toString());
      return Promise.resolve({
        links: [
          { rel: "self", type: "application/activity+json", href: OLD_IRI },
        ],
      });
    };
    fedCtx.getDocumentLoader = () => {
      assert.fail("A signed loader is only needed to fetch a different actor");
    };
    const result = await execute({
      schema,
      document: searchObjectQuery,
      variableValues: { query: `@alice@${HANDLE_HOST}` },
      contextValue: makeUserContext(tx, viewer.account, { fedCtx }),
      onError: "NO_PROPAGATE",
    });

    assert.equal(result.errors, undefined);
    assert.deepEqual(toPlainJson(result.data), {
      searchObject: { url: `/@alice@${HANDLE_HOST}` },
    });
    assert.deepEqual(lookups, [HANDLE]);
  });
});
