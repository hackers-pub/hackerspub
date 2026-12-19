import { assertEquals, assertRejects } from "@std/assert";
import {
  drainRequestWork,
  runWithRequestWork,
} from "@hackerspub/models/request-work";
import postgres from "postgres";
import test from "node:test";
import { trackSqlWork, withIsolatedSavepoints } from "./sql-work.ts";

const databaseUrl = process.env.DATABASE_URL;

test(
  "real PostgreSQL queries remain owned after a sibling fails",
  {
    skip: databaseUrl == null ? "DATABASE_URL is not configured" : false,
    timeout: 10000,
  },
  async () => {
    const sql = trackSqlWork(postgres(databaseUrl!, { max: 2 }));
    try {
      // Use separate, already-established connections to make the fast failure
      // independent of the in-flight sleep query.
      const slowConnection = await sql.reserve();
      const failingConnection = await sql.reserve();
      try {
        let slowFinished = false;
        let sawFailureBeforeSlow = false;
        await assertRejects(() =>
          runWithRequestWork(new AbortController().signal, async () => {
            const slow = slowConnection`select pg_sleep(0.5)`;
            const slowResult = slow.then(() => {
              slowFinished = true;
            });
            // Let the sleep be dispatched before sending the failing query.
            await new Promise((resolve) => setTimeout(resolve, 30));
            try {
              await Promise.all([slowResult, failingConnection`select 1 / 0`]);
            } catch (error) {
              sawFailureBeforeSlow = !slowFinished;
              throw error;
            }
          }),
        );
        assertEquals(sawFailureBeforeSlow, true);
        assertEquals(slowFinished, true);
      } finally {
        slowConnection.release();
        failingConnection.release();
      }
    } finally {
      await sql.end();
    }
  },
);

test(
  "real transaction query work drains inside its callback",
  {
    skip: databaseUrl == null ? "DATABASE_URL is not configured" : false,
    timeout: 10000,
  },
  async () => {
    const sql = trackSqlWork(postgres(databaseUrl!, { max: 2 }));
    try {
      let slowFinished = false;
      await runWithRequestWork(new AbortController().signal, async () => {
        await sql.begin(async (tx) => {
          // The callback receives the transaction-bound client. Its query must
          // drain here; tracking begin() itself would deadlock this drain.
          const pending = tx.unsafe("select pg_sleep(0.1)");
          void pending.then(() => {
            slowFinished = true;
          });
          await drainRequestWork();
          assertEquals(slowFinished, true);
        });
      });
    } finally {
      await sql.end();
    }
  },
);

test(
  "aborting request work cancels a real PostgreSQL sleep and waits for query termination",
  {
    skip: databaseUrl == null ? "DATABASE_URL is not configured" : false,
    timeout: 10000,
  },
  async () => {
    const sql = trackSqlWork(postgres(databaseUrl!, { max: 2 }));
    const abort = new AbortController();
    try {
      // Establish the connection before timing query cancellation.
      await sql`select 1`;
      let querySettled = false;
      let errorCode: unknown;
      const started = performance.now();
      const work = runWithRequestWork(abort.signal, async () => {
        const query = sql`select pg_sleep(5)`;
        void query.then(
          () => {
            querySettled = true;
          },
          (error: unknown) => {
            querySettled = true;
            errorCode = (error as { code?: unknown }).code;
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        abort.abort();
      });
      await work;
      assertEquals(querySettled, true);
      assertEquals(errorCode, "57014");
      if (performance.now() - started >= 3000)
        throw new Error("query was not cancelled promptly");
      assertEquals((await sql`select 1 as value`)[0].value, 1);
    } finally {
      await sql.end();
    }
  },
);

test(
  "a savepoint rollback preserves parent writes and later savepoints",
  {
    skip: databaseUrl == null ? "DATABASE_URL is not configured" : false,
    timeout: 10000,
  },
  async () => {
    const sql = trackSqlWork(postgres(databaseUrl!, { max: 1 }));
    const rollback = new Error("roll back only the first savepoint");
    try {
      await withIsolatedSavepoints(() =>
        sql.begin(async (tx) => {
          await tx.unsafe(
            "create temporary table savepoint_writes (label text) on commit drop",
          );
          const firstStarted = Promise.withResolvers<void>();
          const inspect = Promise.withResolvers<void>();
          const first = tx.savepoint(async (child) => {
            await child.unsafe("insert into savepoint_writes values ('first')");
            firstStarted.resolve();
            await inspect.promise;
            const rows = await child.unsafe<{ label: string }[]>(
              "select label from savepoint_writes order by label",
            );
            assertEquals(
              rows.map((row) => row.label),
              ["first"],
            );
            throw rollback;
          });
          await Promise.race([firstStarted.promise, first]);
          const firstRejected = assertRejects(
            () => first,
            Error,
            rollback.message,
          );
          const parentWrite = tx
            .unsafe("insert into savepoint_writes values ('parent')")
            .execute();
          const second = tx.savepoint(async (child) => {
            const rows = await child.unsafe<{ label: string }[]>(
              "select label from savepoint_writes",
            );
            assertEquals(
              rows.map((row) => row.label),
              ["parent"],
            );
            await child.unsafe(
              "insert into savepoint_writes values ('second')",
            );
          });
          inspect.resolve();
          await Promise.all([firstRejected, parentWrite, second]);
          const rows = await tx.unsafe<{ label: string }[]>(
            "select label from savepoint_writes order by label",
          );
          assertEquals(
            rows.map((row) => row.label),
            ["parent", "second"],
          );
        }),
      );
    } finally {
      await sql.end();
    }
  },
);

test(
  "ordinary transactions can use the parent client inside a savepoint",
  {
    skip: databaseUrl == null ? "DATABASE_URL is not configured" : false,
    timeout: 10000,
  },
  async () => {
    const sql = trackSqlWork(postgres(databaseUrl!, { max: 1 }));
    try {
      await sql.begin(async (tx) => {
        let parentFinished = false;
        await tx.savepoint(async (child) => {
          const parent = tx.unsafe("select 1").then(() => {
            parentFinished = true;
          });
          // The child query can finish even if the parent is blocked. Assert
          // before waiting for the parent so a regression fails without hanging.
          await child.unsafe("select 2");
          assertEquals(parentFinished, true);
          await parent;
        });
      });
    } finally {
      await sql.end();
    }
  },
);
