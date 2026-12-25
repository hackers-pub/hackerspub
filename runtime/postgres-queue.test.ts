import { ParallelMessageQueue } from "@fedify/fedify";
import { PostgresMessageQueue } from "@fedify/postgres";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import postgres from "postgres";

test("Postgres queue retries initialization after a shared transient failure", async () => {
  const failure = Object.assign(new Error("statement timeout"), {
    name: "PostgresError",
    code: "57014",
  });
  let statements = 0;
  let rejectInitialization: (error: Error) => void = () => {
    throw new Error("Initialization has not started");
  };
  const pending = new Promise<never>((_, reject) => {
    rejectInitialization = reject;
  });
  const sql = Object.assign(
    (strings: TemplateStringsArray | string) => {
      if (!Array.isArray(strings)) return strings;
      statements++;
      if (statements === 1) return pending;
      return Object.assign(Promise.resolve([{ test: '{"foo":1}' }]), {
        describe: async () => ({ columns: [{ table: 1 }] }),
        values: async () => [
          ["failed_attempts", null],
          ["lease_token", null],
          ["lease_until", null],
        ],
      });
    },
    { json: (value: unknown) => value },
  );
  const queue = new PostgresMessageQueue(
    sql as unknown as ConstructorParameters<typeof PostgresMessageQueue>[0],
  );

  const first = queue.initialize();
  const concurrent = queue.initialize();
  const failed = Promise.all([
    assert.rejects(first, (error: unknown) => error === failure),
    assert.rejects(concurrent, (error: unknown) => error === failure),
  ]);
  assert.equal(statements, 1);
  rejectInitialization(failure);
  await failed;

  await queue.initialize();
  assert.ok(statements > 1);
  const initializedStatements = statements;
  await queue.initialize();
  assert.equal(statements, initializedStatements);
});

const databaseUrl = process.env.DATABASE_URL;

for (const timedOut of [false, true]) {
  test(
    `Postgres inbox shutdown preserves one job ${timedOut ? "after" : "before"} handler timeout`,
    { skip: databaseUrl == null, timeout: 10000 },
    async (t) => {
      const sql = postgres(databaseUrl!);
      const tableName = `test_inbox_${randomUUID().replaceAll("-", "")}`;
      const backend = new PostgresMessageQueue(sql, {
        tableName,
        handlerTimeout: { milliseconds: timedOut ? 50 : 180000 },
        pollInterval: { milliseconds: 100 },
      });
      const queue = new ParallelMessageQueue(backend, 1);
      const shutdown = new AbortController();
      const restart = new AbortController();
      const started = Promise.withResolvers<void>();
      const handler = Promise.withResolvers<void>();
      const table = sql(tableName);
      const message = { activity: "inbox message" };
      let firstListener: Promise<void> | undefined;
      let nextListener: Promise<void> | undefined;
      let retried: unknown;

      try {
        await queue.enqueue(message);
        const original = await sql`SELECT id FROM ${table}`;
        assert.equal(original.length, 1);

        firstListener = queue.listen(
          () => {
            started.resolve();
            return handler.promise;
          },
          { signal: AbortSignal.any([shutdown.signal, t.signal]) },
        );
        await Promise.race([
          started.promise,
          firstListener.then(() => {
            throw new Error("Inbox listener stopped before starting the job");
          }),
        ]);

        if (timedOut) {
          // Wait for PostgreSQL to persist the timeout before stopping the worker.
          while (true) {
            const [job] = await sql`SELECT failed_attempts FROM ${table}`;
            if (job?.failed_attempts === 1) break;
            await delay(20, undefined, { signal: t.signal });
          }
        }

        shutdown.abort();
        await firstListener;
        assert.deepEqual(await sql`SELECT id FROM ${table}`, original);
        handler.resolve();

        // Simulate the lease or retry delay expiring before another worker claims it.
        await sql`UPDATE ${table} SET lease_until = clock_timestamp() - interval '1 second'`;
        nextListener = queue.listen(
          (job) => {
            retried = job;
            restart.abort();
          },
          { signal: AbortSignal.any([restart.signal, t.signal]) },
        );
        await nextListener;
        assert.deepEqual(retried, message);
        assert.equal((await sql`SELECT id FROM ${table}`).length, 0);
      } finally {
        shutdown.abort();
        restart.abort();
        handler.resolve();
        await Promise.allSettled([firstListener, nextListener]);
        try {
          await backend.drop();
        } finally {
          await sql.end();
        }
      }
    },
  );
}
