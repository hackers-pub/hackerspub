import { DrizzleQueryError, is } from "drizzle-orm";

/** Replaces every bound parameter of a redacted query error. */
export const REDACTED_QUERY_PARAMETER = "[redacted]";

/**
 * Login session IDs are bearer credentials, so they must not reach logs or
 * error reports.  Drizzle wraps a failed query in a `DrizzleQueryError` whose
 * `message` and `params` contain every bound parameter, which would leak any
 * session ID the query binds to whoever logs or reports the error.
 *
 * Returns a copy of `error` with all parameters replaced by
 * {@link REDACTED_QUERY_PARAMETER} when it is a `DrizzleQueryError` for a query
 * that references the `session_id` column; the query text (whose values are
 * all bound parameters), the cause, and the stack frames are kept.  Any other
 * error is returned unchanged.
 */
export function redactSessionQueryError(error: unknown): unknown {
  if (!is(error, DrizzleQueryError)) return error;
  if (!error.query.includes('"session_id"')) return error;
  const params = Array.isArray(error.params) ? error.params : [];
  const redacted = new DrizzleQueryError(
    error.query,
    params.map(() => REDACTED_QUERY_PARAMETER),
    error.cause,
  );
  // Keep the original stack frames, which point at the failing call site,
  // under the redacted header.  The header embeds the message (and so the
  // parameters); if it is not where expected, keep the new error's own stack.
  const header = `${error.name}: ${error.message}`;
  if (error.stack?.startsWith(header)) {
    redacted.stack =
      `${redacted.name}: ${redacted.message}` +
      error.stack.slice(header.length);
  }
  return redacted;
}

/**
 * Runs `operation` and rethrows its error through
 * {@link redactSessionQueryError}.  Wrap every operation whose queries bind a
 * login session ID.
 */
export async function withSessionQueryErrorsRedacted<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw redactSessionQueryError(error);
  }
}
