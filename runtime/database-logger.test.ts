import { pushNotificationTargetTable } from "@hackerspub/models/schema";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { deepEqual, equal, ok } from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { getDatabaseLogger } from "./database-logger.ts";

const records: LogRecord[] = [];
const sessionId = "0e0b0366-13ca-4bef-bf11-df5f23399c78";

beforeEach(async () => {
  records.length = 0;
  await configure({
    sinks: {
      buffer: (record) => {
        records.push(record);
      },
    },
    loggers: [
      {
        category: ["logtape", "meta"],
        lowestLevel: "warning",
        sinks: ["buffer"],
      },
      { category: ["drizzle-orm"], lowestLevel: "debug", sinks: ["buffer"] },
    ],
  });
});
afterEach(reset);

function assertTemplateOnly(query: { sql: string; params: unknown[] }): void {
  ok(query.params.includes(sessionId));
  getDatabaseLogger().logQuery(query.sql, query.params);
  equal(records.length, 1);
  const [record] = records;
  ok(
    !JSON.stringify(record).includes(sessionId),
    "Session ID leaked into the log record",
  );
  equal(record.properties.query, query.sql);
  equal(record.properties.formattedQuery, query.sql);
  deepEqual(record.properties.params, []);
  ok(record.message.join("").includes(query.sql));
}

test("APNs target upserts log only the SQL template", () => {
  const table = pushNotificationTargetTable;
  const values = {
    id: "0e0b0366-13ca-4bef-bf11-df5f23399c79",
    accountId: "0e0b0366-13ca-4bef-bf11-df5f23399c80",
    service: "apns",
    token: "a".repeat(64),
    sessionId,
    apnsEnvironment: "production",
  } satisfies typeof table.$inferInsert;
  const query = drizzle
    .mock()
    .insert(table)
    .values(values)
    .onConflictDoUpdate({
      target: [table.service, table.token],
      targetWhere: isNotNull(table.token),
      set: {
        accountId: values.accountId,
        token: values.token,
        endpoint: null,
        p256dh: null,
        auth: null,
        expirationTime: null,
        sessionId,
        apnsEnvironment: values.apnsEnvironment,
        updated: sql`CURRENT_TIMESTAMP`,
      },
    })
    .returning()
    .toSQL();
  ok(query.sql.includes('"session_id" = $'));
  assertTemplateOnly(query);
});

test("deleting APNs targets by session logs only the SQL template", () => {
  const table = pushNotificationTargetTable;
  const query = drizzle
    .mock()
    .delete(table)
    .where(and(eq(table.service, "apns"), eq(table.sessionId, sessionId)))
    .returning({ id: table.id })
    .toSQL();
  ok(query.sql.includes('"push_notification_target"."session_id" = $'));
  assertTemplateOnly(query);
});

test("queries without the session column still log parameters", () => {
  const query = 'select * from "account" where "username" = $1';
  getDatabaseLogger().logQuery(query, ["example"]);
  equal(records.length, 1);
  const [record] = records;
  equal(record.properties.query, query);
  equal(record.properties.formattedQuery, query.replace("$1", "'example'"));
  deepEqual(record.properties.params, ["example"]);
  ok(record.message.join("").includes("'example'"));
});
