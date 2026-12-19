import assert from "node:assert";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  runWithRequestWork,
  trackRequestWork,
} from "@hackerspub/models/request-work";
import { createContextCache, initContextCache } from "@pothos/core";
import DataLoader from "dataloader";
import { DrizzleQueryError } from "drizzle-orm";
import { buildSchema, execute, GraphQLError, parse } from "graphql";
import type { Plugin as EnvelopPlugin } from "graphql-yoga";
import postgres from "postgres";
import type { UserContext } from "./builder.ts";
import { useQuerySnapshotTransaction } from "./query-tx-plugin.ts";
import { instrumentRequestWork } from "./request-work.ts";

function makePgError(code: string): postgres.PostgresError {
  const err = new postgres.PostgresError(`pg error ${code}`);
  // `code` is a writable property on PostgresError instances.
  (err as unknown as Record<string, unknown>).code = code;
  return err;
}

type OnExecuteHook = NonNullable<EnvelopPlugin<UserContext>["onExecute"]>;
type OnExecutePayload = Parameters<OnExecuteHook>[0];
type ExecuteFn = OnExecutePayload["executeFn"];

interface StubDb {
  readonly id: "root-db";
  transaction(
    cb: (tx: { readonly id: "tx" }) => Promise<unknown>,
    config: { isolationLevel?: string; accessMode?: string },
  ): Promise<unknown>;
}

interface StubApplicationContext {
  readonly db: unknown;
  readonly rootDb?: unknown;
  readonly afterCommit?: Array<() => Promise<void> | void>;
  withDatabase(db: unknown): StubApplicationContext;
  lookupObject(value: URL): Promise<null>;
}

function makeStubApplicationContext(
  db: unknown,
  onLookup: (db: unknown) => void = () => {},
): StubApplicationContext {
  return {
    db,
    withDatabase(nextDb) {
      return makeStubApplicationContext(nextDb, onLookup);
    },
    lookupObject(_value) {
      onLookup(db);
      return Promise.resolve(null);
    },
  };
}

interface Harness {
  readonly stubDb: StubDb;
  readonly txCalls: Array<{
    config: { isolationLevel?: string; accessMode?: string };
  }>;
  readonly fedData: StubApplicationContext;
  readonly lookupState: { db?: unknown };
  readonly transactionState: { open: boolean };
  readonly payload: OnExecutePayload;
  registeredExecute: ExecuteFn | undefined;
  innerExecuteSawCtxDb?: unknown;
  innerExecuteSawFedDb?: unknown;
}

function buildHarness(
  documentSource: string,
  operationName: string | null = null,
): Harness {
  const txCalls: Harness["txCalls"] = [];
  const transactionState = { open: false };
  const stubDb: StubDb = {
    id: "root-db",
    async transaction(cb, config) {
      txCalls.push({ config });
      transactionState.open = true;
      try {
        return await cb({ id: "tx" });
      } finally {
        transactionState.open = false;
      }
    },
  };
  const lookupState: { db?: unknown } = {};
  const fedData = makeStubApplicationContext(
    stubDb,
    (db) => (lookupState.db = db),
  );
  const contextValue = {
    request: new Request("https://example.com/graphql"),
    db: stubDb,
    fedCtx: fedData,
  } as unknown as UserContext;
  const harness: Harness = {
    stubDb,
    txCalls,
    fedData,
    lookupState,
    transactionState,
    registeredExecute: undefined,
    payload: {
      args: {
        document: parse(documentSource),
        operationName,
        contextValue,
        // The remaining fields are unused by the plugin under test.
      } as unknown as OnExecutePayload["args"],
      executeFn: (async (args) => {
        const innerCtx = args.contextValue as unknown as {
          db: unknown;
          fedCtx: StubApplicationContext;
        };
        harness.innerExecuteSawCtxDb = innerCtx.db;
        harness.innerExecuteSawFedDb = innerCtx.fedCtx.db;
        await innerCtx.fedCtx.lookupObject(new URL("https://example.com/"));
        return { data: { __typename: "Query" } };
      }) as ExecuteFn,
      setExecuteFn(fn: ExecuteFn) {
        harness.registeredExecute = fn;
      },
      setResultAndStopExecution() {
        throw new Error("setResultAndStopExecution should not be called");
      },
      context: contextValue,
      extendContext() {
        throw new Error("extendContext should not be called");
      },
    } as unknown as OnExecutePayload,
  };
  return harness;
}

test("useQuerySnapshotTransaction wraps a query in REPEATABLE READ", async () => {
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness("query Q { __typename }", "Q");

  await plugin.onExecute!(h.payload);
  assert.ok(
    typeof h.registeredExecute === "function",
    "expected setExecuteFn to be called",
  );

  const result = await h.registeredExecute!(h.payload.args);

  assert.deepEqual(h.txCalls.length, 1);
  assert.deepEqual(h.txCalls[0].config.isolationLevel, "repeatable read");
  // No `accessMode: "read only"` — query resolvers like `searchObject`
  // legitimately write (e.g. `addPostToTimeline`, `persistPost` through
  // `ctx.fedCtx`), and locking them out would regress those flows.
  assert.deepEqual(h.txCalls[0].config.accessMode, undefined);
  // Both ctx.db and ctx.fedCtx.db should observe the swap so any
  // model helper invoked via fedCtx (persistActor / persistPost / ...)
  // shares the transaction snapshot.
  assert.deepEqual(
    (h.innerExecuteSawCtxDb as { id?: string } | undefined)?.id,
    "tx",
  );
  assert.deepEqual(
    (h.innerExecuteSawFedDb as { id?: string } | undefined)?.id,
    "tx",
  );
  assert.deepEqual(
    (h.lookupState.db as { id?: string } | undefined)?.id,
    "tx",
    "Fedify helpers must close over the transaction-scoped context",
  );
  // The request context retains its original database handles.
  assert.deepEqual(
    (h.payload.args.contextValue as unknown as { db: { id: string } }).db.id,
    "root-db",
  );
  assert.deepEqual(
    (h.fedData.db as { id?: string } | undefined)?.id,
    "root-db",
  );
  assert.deepEqual(
    (result as { data: { __typename: string } }).data.__typename,
    "Query",
  );
});

test("useQuerySnapshotTransaction skips explicitly classified cheap queries", async () => {
  const h = buildHarness("query Q { __typename }", "Q");
  const plugin = useQuerySnapshotTransaction({
    shouldSkip(args, ctx) {
      assert.equal(args, h.payload.args);
      assert.equal(ctx, h.payload.args.contextValue);
      return true;
    },
  });
  await plugin.onExecute!(h.payload);
  assert.equal(h.registeredExecute, undefined);
  assert.equal(h.txCalls.length, 0);
});

test("useQuerySnapshotTransaction drains raw siblings before committing the snapshot", async () => {
  const h = buildHarness("query Q { __typename }", "Q");
  const sibling = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  let executionCtx: UserContext | undefined;
  h.payload.executeFn = (async (args) => {
    executionCtx = args.contextValue as UserContext;
    trackRequestWork(sibling.promise);
    returned.resolve();
    return { data: null };
  }) as ExecuteFn;
  await useQuerySnapshotTransaction().onExecute!(h.payload);
  let completed = false;
  const execution = runWithRequestWork(
    new AbortController().signal,
    async () => {
      const result = await h.registeredExecute!(h.payload.args);
      completed = true;
      return result;
    },
  );
  await returned.promise;
  await setImmediate();
  assert.equal(completed, false);
  assert.equal(h.transactionState.open, true);
  assert.ok(executionCtx);
  assert.equal((executionCtx.db as unknown as { id: string }).id, "tx");
  assert.equal((executionCtx.fedCtx.db as unknown as { id: string }).id, "tx");
  sibling.resolve();
  await execution;
  assert.equal(h.transactionState.open, false);
  const requestCtx = h.payload.args.contextValue as UserContext;
  assert.equal(requestCtx.db, h.stubDb);
  assert.equal(requestCtx.fedCtx, h.fedData);
});

test("useQuerySnapshotTransaction drains a failed attempt before retry and after-commit tasks", async () => {
  const h = buildHarness("query Q { __typename }", "Q");
  const sibling = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  let attempts = 0;
  let afterCommit = false;
  h.payload.executeFn = (async (args) => {
    attempts++;
    if (attempts === 1) {
      trackRequestWork(sibling.promise);
      failed.resolve();
      throw makePgError("40001");
    }
    (args.contextValue as UserContext).fedCtx.afterCommit!.push(() => {
      assert.equal(h.transactionState.open, false);
      afterCommit = true;
    });
    return { data: { __typename: "Query" } };
  }) as ExecuteFn;
  await useQuerySnapshotTransaction().onExecute!(h.payload);
  const execution = runWithRequestWork(new AbortController().signal, async () =>
    h.registeredExecute!(h.payload.args),
  );
  await failed.promise;
  await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(afterCommit, false);
  sibling.reject(new Error("late sibling also failed"));
  await execution;
  assert.equal(attempts, 2);
  assert.equal(afterCommit, true);
});

test(
  "useQuerySnapshotTransaction drains a sibling after an early executor error without an outer scope",
  { timeout: 5000 },
  async () => {
    const h = buildHarness("query Q { broken sibling }", "Q");
    const schema = buildSchema(
      "type Query { broken: String!, sibling: String }",
    );
    const fields = schema.getQueryType()!.getFields();
    const sibling = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    let attempts = 0;
    fields.broken.resolve = async () => {
      if (attempts === 1) throw makePgError("40001");
      return "ok";
    };
    fields.sibling.resolve = async () => {
      if (attempts === 1) {
        await sibling.promise;
        assert.equal(attempts, 1);
        assert.equal(h.transactionState.open, true);
      }
      return "ok";
    };
    instrumentRequestWork(schema);
    h.payload.executeFn = async (args) => {
      attempts++;
      const result = await execute({ ...args, schema });
      if (attempts === 1) {
        assert.equal(
          result.errors?.[0].originalError instanceof postgres.PostgresError,
          true,
        );
        returned.resolve();
      }
      return result;
    };
    await useQuerySnapshotTransaction().onExecute!(h.payload);
    const execution = h.registeredExecute!(h.payload.args);
    try {
      await returned.promise;
      await setImmediate();
      assert.equal(attempts, 1);
      assert.equal(h.transactionState.open, true);
    } finally {
      sibling.resolve();
    }
    const result = await execution;
    assert.equal(attempts, 2);
    assert.deepEqual({ ...result.data }, { broken: "ok", sibling: "ok" });
  },
);

test("useQuerySnapshotTransaction defers work until after commit", async () => {
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness("query Q { __typename }", "Q");
  let backgroundRanInTransaction: boolean | undefined;
  h.payload.executeFn = (async (args) => {
    const innerCtx = args.contextValue as unknown as {
      fedCtx: StubApplicationContext;
    };
    const txCtx = innerCtx.fedCtx;
    assert.deepEqual(txCtx.rootDb, h.stubDb);
    assert.ok(txCtx.afterCommit != null);
    txCtx.afterCommit.push(async () => {
      backgroundRanInTransaction = h.transactionState.open;
      await txCtx
        .withDatabase(txCtx.rootDb)
        .lookupObject(new URL("https://example.com/background"));
    });
    return { data: { __typename: "Query" } };
  }) as ExecuteFn;

  await plugin.onExecute!(h.payload);
  await h.registeredExecute!(h.payload.args);

  assert.deepEqual(backgroundRanInTransaction, false);
  assert.deepEqual(h.lookupState.db, h.stubDb);
});

test("useQuerySnapshotTransaction continues after an after-commit failure", async () => {
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness("query Q { __typename }", "Q");
  let subsequentTaskRan = false;
  h.payload.executeFn = (async (args) => {
    const innerCtx = args.contextValue as unknown as {
      fedCtx: StubApplicationContext;
    };
    innerCtx.fedCtx.afterCommit?.push(
      () => Promise.reject(new Error("background failure")),
      () => {
        subsequentTaskRan = true;
      },
    );
    return { data: { __typename: "Query" } };
  }) as ExecuteFn;

  await plugin.onExecute!(h.payload);
  const result = await h.registeredExecute!(h.payload.args);

  assert.deepEqual(subsequentTaskRan, true);
  assert.deepEqual(
    (result as { data: { __typename: string } }).data.__typename,
    "Query",
  );
});

test("useQuerySnapshotTransaction preserves the request db handles when execute throws", async () => {
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness("query Q { __typename }", "Q");
  h.payload.executeFn = (() => {
    throw new Error("boom");
  }) as ExecuteFn;

  await plugin.onExecute!(h.payload);

  let caught: unknown;
  try {
    await h.registeredExecute!(h.payload.args);
  } catch (e) {
    caught = e;
  }

  assert.ok(caught instanceof Error && caught.message === "boom");
  assert.deepEqual(
    (h.payload.args.contextValue as unknown as { db: { id: string } }).db.id,
    "root-db",
  );
  assert.deepEqual(
    (h.fedData.db as { id?: string } | undefined)?.id,
    "root-db",
  );
});

test("useQuerySnapshotTransaction does not wrap a mutation", async () => {
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness("mutation M { __typename }", "M");

  await plugin.onExecute!(h.payload);

  assert.deepEqual(h.registeredExecute, undefined);
  assert.deepEqual(h.txCalls.length, 0);
});

test("useQuerySnapshotTransaction does not wrap a subscription", async () => {
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness("subscription S { __typename }", "S");

  await plugin.onExecute!(h.payload);

  assert.deepEqual(h.registeredExecute, undefined);
  assert.deepEqual(h.txCalls.length, 0);
});

test("useQuerySnapshotTransaction selects the operation by name", async () => {
  const plugin = useQuerySnapshotTransaction();
  const source = `
    query Q { __typename }
    mutation M { __typename }
  `;

  const queryHarness = buildHarness(source, "Q");
  await plugin.onExecute!(queryHarness.payload);
  assert.ok(typeof queryHarness.registeredExecute === "function");

  const mutationHarness = buildHarness(source, "M");
  await plugin.onExecute!(mutationHarness.payload);
  assert.deepEqual(mutationHarness.registeredExecute, undefined);
});

test("useQuerySnapshotTransaction skips ambiguous documents", async () => {
  // Multiple operations + no operationName is an error for `graphql.execute`
  // to surface — we don't want to wrap anything in that case.
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness(`query Q { __typename } query R { __typename }`, null);

  await plugin.onExecute!(h.payload);

  assert.deepEqual(h.registeredExecute, undefined);
  assert.deepEqual(h.txCalls.length, 0);
});

test("useQuerySnapshotTransaction handles an unnamed single query", async () => {
  const plugin = useQuerySnapshotTransaction();
  const h = buildHarness(`{ __typename }`, null);

  await plugin.onExecute!(h.payload);

  assert.ok(typeof h.registeredExecute === "function");
  await h.registeredExecute!(h.payload.args);
  assert.deepEqual(h.txCalls.length, 1);
});

test("useQuerySnapshotTransaction retries on serialization failure (40001)", async () => {
  const plugin = useQuerySnapshotTransaction();
  let calls = 0;
  const txCalls: number[] = [];
  const stubDb = {
    id: "root-db" as const,
    async transaction(
      cb: (tx: { readonly id: "tx" }) => Promise<unknown>,
      _config: { isolationLevel?: string },
    ): Promise<unknown> {
      const n = ++calls;
      txCalls.push(n);
      if (n === 1)
        throw new DrizzleQueryError("insert", [], makePgError("40001"));
      return await cb({ id: "tx" });
    },
  };
  const contextValue = {
    request: new Request("https://example.com/graphql"),
    db: stubDb,
    fedCtx: makeStubApplicationContext(stubDb),
  } as unknown as UserContext;
  let registeredExecute: ExecuteFn | undefined;
  const payload = {
    args: {
      document: parse("query Q { __typename }"),
      operationName: "Q",
      contextValue,
    } as unknown as OnExecutePayload["args"],
    executeFn: (async () => ({ data: { __typename: "Query" } })) as ExecuteFn,
    setExecuteFn(fn: ExecuteFn) {
      registeredExecute = fn;
    },
    setResultAndStopExecution() {},
    context: contextValue,
    extendContext() {},
  } as unknown as OnExecutePayload;

  await plugin.onExecute!(payload);
  assert.ok(typeof registeredExecute === "function");
  const result = await registeredExecute!(payload.args);

  assert.deepEqual(txCalls.length, 2, "should have retried once");
  assert.deepEqual(
    (result as { data: { __typename: string } }).data.__typename,
    "Query",
  );
});

test("useQuerySnapshotTransaction starts with fresh caches when a resolver reports a savepoint failure", async () => {
  const h = buildHarness("query Q { __typename }", "Q");
  const requestCtx = h.payload.args.contextValue as UserContext;
  Object.assign(requestCtx, initContextCache());
  const pothosCache = createContextCache((_ctx: UserContext) => new Set());
  pothosCache(requestCtx).add("request");
  requestCtx.actorByIdLoader = new DataLoader(async (keys) =>
    keys.map(() => null),
  );
  let calls = 0;
  h.payload.executeFn = async (args) => {
    const ctx = args.contextValue as UserContext;
    assert.equal(ctx.actorByIdLoader, undefined);
    assert.equal(ctx.postVisibleLoader, undefined);
    assert.equal(pothosCache(ctx).size, 0);
    if (++calls === 1) {
      ctx.actorByIdLoader = new DataLoader(async (keys) =>
        keys.map(() => null),
      );
      ctx.postVisibleLoader = new Map();
      pothosCache(ctx).add("first attempt");
      return {
        errors: [
          new GraphQLError("The actor handoff could not be serialized", {
            originalError: new DrizzleQueryError(
              "update",
              [],
              makePgError("40001"),
            ),
          }),
        ],
      };
    }
    return { data: { __typename: "Query" } };
  };

  await useQuerySnapshotTransaction().onExecute!(h.payload);
  assert.deepEqual(await h.registeredExecute!(h.payload.args), {
    data: { __typename: "Query" },
  });
  assert.equal(h.txCalls.length, 2);
  assert.deepEqual(pothosCache(requestCtx), new Set(["request"]));
});

test("useQuerySnapshotTransaction retries on deadlock (40P01)", async () => {
  const plugin = useQuerySnapshotTransaction();
  let calls = 0;
  const stubDb = {
    id: "root-db" as const,
    async transaction(
      cb: (tx: { readonly id: "tx" }) => Promise<unknown>,
      _config: { isolationLevel?: string },
    ): Promise<unknown> {
      if (++calls === 1) throw makePgError("40P01");
      return await cb({ id: "tx" });
    },
  };
  const contextValue = {
    request: new Request("https://example.com/graphql"),
    db: stubDb,
    fedCtx: makeStubApplicationContext(stubDb),
  } as unknown as UserContext;
  let registeredExecute: ExecuteFn | undefined;
  const payload = {
    args: {
      document: parse("query Q { __typename }"),
      operationName: "Q",
      contextValue,
    } as unknown as OnExecutePayload["args"],
    executeFn: (async () => ({ data: { __typename: "Query" } })) as ExecuteFn,
    setExecuteFn(fn: ExecuteFn) {
      registeredExecute = fn;
    },
    setResultAndStopExecution() {},
    context: contextValue,
    extendContext() {},
  } as unknown as OnExecutePayload;

  await plugin.onExecute!(payload);
  assert.ok(typeof registeredExecute === "function");
  await registeredExecute!(payload.args);

  assert.deepEqual(calls, 2, "should have retried once after deadlock");
});

test("useQuerySnapshotTransaction gives up after maxRetries", async () => {
  const plugin = useQuerySnapshotTransaction({ maxRetries: 2 });
  let calls = 0;
  const stubDb = {
    id: "root-db" as const,
    async transaction(
      _cb: (tx: { readonly id: "tx" }) => Promise<unknown>,
      _config: { isolationLevel?: string },
    ): Promise<unknown> {
      calls++;
      throw makePgError("40001");
    },
  };
  const contextValue = {
    request: new Request("https://example.com/graphql"),
    db: stubDb,
    fedCtx: makeStubApplicationContext(stubDb),
  } as unknown as UserContext;
  let registeredExecute: ExecuteFn | undefined;
  const payload = {
    args: {
      document: parse("query Q { __typename }"),
      operationName: "Q",
      contextValue,
    } as unknown as OnExecutePayload["args"],
    executeFn: (async () => ({ data: { __typename: "Query" } })) as ExecuteFn,
    setExecuteFn(fn: ExecuteFn) {
      registeredExecute = fn;
    },
    setResultAndStopExecution() {},
    context: contextValue,
    extendContext() {},
  } as unknown as OnExecutePayload;

  await plugin.onExecute!(payload);
  assert.ok(typeof registeredExecute === "function");
  await assert.rejects(
    () => registeredExecute!(payload.args),
    postgres.PostgresError,
  );

  assert.deepEqual(
    calls,
    3,
    "should have tried 3 times (1 initial + 2 retries)",
  );
});

test("useQuerySnapshotTransaction does not retry non-retryable errors", async () => {
  const plugin = useQuerySnapshotTransaction();
  let calls = 0;
  const stubDb = {
    id: "root-db" as const,
    async transaction(
      _cb: (tx: { readonly id: "tx" }) => Promise<unknown>,
      _config: { isolationLevel?: string },
    ): Promise<unknown> {
      calls++;
      throw new Error("some other error");
    },
  };
  const contextValue = {
    request: new Request("https://example.com/graphql"),
    db: stubDb,
    fedCtx: makeStubApplicationContext(stubDb),
  } as unknown as UserContext;
  let registeredExecute: ExecuteFn | undefined;
  const payload = {
    args: {
      document: parse("query Q { __typename }"),
      operationName: "Q",
      contextValue,
    } as unknown as OnExecutePayload["args"],
    executeFn: (async () => ({ data: { __typename: "Query" } })) as ExecuteFn,
    setExecuteFn(fn: ExecuteFn) {
      registeredExecute = fn;
    },
    setResultAndStopExecution() {},
    context: contextValue,
    extendContext() {},
  } as unknown as OnExecutePayload;

  await plugin.onExecute!(payload);
  assert.ok(typeof registeredExecute === "function");
  await assert.rejects(
    () => registeredExecute!(payload.args),
    (e: unknown) =>
      e instanceof Error && e.message.includes("some other error"),
  );

  assert.deepEqual(calls, 1, "should not have retried a non-retryable error");
});
