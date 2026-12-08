import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { DrizzleQueryError, is } from "drizzle-orm";
import {
  REDACTED_QUERY_PARAMETER,
  redactSessionQueryError,
  withSessionQueryErrorsRedacted,
} from "./session-query-error.ts";

const sessionId = "019c1234-5678-7abc-8def-0123456789ab";
const sessionQuery =
  'delete from "push_notification_target" where "push_notification_target"."service" = $1 and "push_notification_target"."session_id" = $2';

test("redactSessionQueryError() redacts the parameters of session queries", () => {
  const cause = new Error("canceling statement due to statement timeout");
  const original = new DrizzleQueryError(
    sessionQuery,
    ["apns", sessionId],
    cause,
  );
  assert.match(original.message, new RegExp(sessionId));

  const redacted = redactSessionQueryError(original);

  assert.ok(is(redacted, DrizzleQueryError));
  assert.ok(redacted instanceof DrizzleQueryError);
  assert.notEqual(redacted, original);
  assert.equal(redacted.query, sessionQuery);
  assert.deepEqual(redacted.params, [
    REDACTED_QUERY_PARAMETER,
    REDACTED_QUERY_PARAMETER,
  ]);
  assert.equal(redacted.cause, cause);
  assert.equal(redacted.name, "DrizzleQueryError");
  assert.match(redacted.message, /"session_id" = \$2/);
  for (const text of [
    redacted.message,
    String(redacted.stack),
    inspect(redacted, { depth: 5 }),
    JSON.stringify(redacted),
  ]) {
    assert.doesNotMatch(text, new RegExp(sessionId));
  }
  // The original stack frames are kept under the redacted header.
  assert.equal(
    String(redacted.stack).split("\n").slice(-3).join("\n"),
    String(original.stack).split("\n").slice(-3).join("\n"),
  );
});

test("redactSessionQueryError() leaves other errors unchanged", () => {
  const otherQuery = new DrizzleQueryError(
    'select "id" from "account" where "id" = $1',
    [sessionId],
  );
  assert.equal(redactSessionQueryError(otherQuery), otherQuery);
  const plain = new Error(`plain ${sessionId}`);
  assert.equal(redactSessionQueryError(plain), plain);
  assert.equal(redactSessionQueryError("string"), "string");
  assert.equal(redactSessionQueryError(undefined), undefined);
});

test("withSessionQueryErrorsRedacted() rethrows redacted errors", async () => {
  assert.equal(
    await withSessionQueryErrorsRedacted(() => Promise.resolve(1)),
    1,
  );
  const error = await withSessionQueryErrorsRedacted(() =>
    Promise.reject(new DrizzleQueryError(sessionQuery, ["apns", sessionId])),
  ).then(
    () => assert.fail("expected a rejection"),
    (error: unknown) => error,
  );
  assert.ok(is(error, DrizzleQueryError));
  assert.doesNotMatch(error.message, new RegExp(sessionId));
  class Custom extends Error {}
  const custom = new Custom("custom");
  await assert.rejects(
    withSessionQueryErrorsRedacted(() => Promise.reject(custom)),
    (thrown) => thrown === custom,
  );
});
