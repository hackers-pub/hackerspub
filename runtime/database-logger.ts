import { getLogger } from "@logtape/drizzle-orm";
import type { Logger } from "drizzle-orm/logger";

export function getDatabaseLogger(): Logger {
  const logger = getLogger();
  return {
    logQuery(query, params) {
      // Session IDs are bearer credentials. Omit parameters so the adapter
      // keeps the SQL template rather than interpolating any values.
      logger.logQuery(query, query.includes('"session_id"') ? [] : params);
    },
  };
}
