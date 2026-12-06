import { getLogger } from "@logtape/logtape";
import {
  getInvitationAutoDistributionEnabled,
  regenerateInvitations,
} from "@hackerspub/models/admin";
import { pruneExpiredArticleViewDeduplications } from "@hackerspub/models/article-analytics";
import { sweepExpiredSuspensionRescores } from "@hackerspub/models/moderation";
import {
  drainNewsRescoreQueue,
  recomputeNewsScores,
} from "@hackerspub/models/news";
import { pruneOutboxEvents } from "@hackerspub/models/outbox";
import { notifyEndedPolls } from "@hackerspub/models/poll";
import { prunePushNotificationTargetsForEndedSessions } from "@hackerspub/models/push-session";
import type { Database } from "@hackerspub/models/db";
import type { ContextData } from "@hackerspub/models/context";
import type { Transport } from "@upyo/core";
import type { EmailBudgetConfig } from "@hackerspub/runtime/config";
import { sql } from "drizzle-orm";
import type Keyv from "keyv";
import {
  getNotificationDigestPeriodStart,
  sendNotificationDigests,
} from "./notification-digest.ts";

export interface WorkerJob {
  readonly name: string;
  readonly schedule: string;
  run(scheduled?: Date, signal?: AbortSignal): Promise<void>;
}

interface WorkerJobSchedule {
  readonly name: string;
  readonly schedule: string;
}

export const WORKER_JOB_SCHEDULES = {
  recomputeNewsScores: {
    name: "recompute-news-scores",
    schedule: "*/5 * * * *",
  },
  drainNewsRescoreQueue: {
    name: "drain-news-rescore-queue",
    schedule: "* * * * *",
  },
  notifyEndedPolls: {
    name: "notify-ended-polls",
    schedule: "* * * * *",
  },
  sendWeeklyNotificationDigests: {
    name: "send-weekly-notification-digests.v2",
    schedule: "2-57/5 * * * 1",
  },
  sendDailyNotificationDigests: {
    name: "send-daily-notification-digests.v2",
    schedule: "2-57/5 * * * *",
  },
  pruneTransactionalOutbox: {
    name: "prune-transactional-outbox",
    schedule: "30 3 * * *",
  },
  pruneArticleViewDeduplications: {
    name: "prune-article-view-deduplications",
    schedule: "45 3 * * *",
  },
  distributeInvitations: {
    name: "distribute-invitations",
    schedule: "15 0 * * 1,4",
  },
  pruneSessionBoundPushTargets: {
    name: "prune-session-bound-push-targets",
    schedule: "20 4 * * *",
  },
} as const satisfies Record<string, WorkerJobSchedule>;

export interface WorkerJobResources {
  readonly db: Database;
  readonly kv?: Keyv;
  readonly email: Transport;
  readonly emailFrom: string;
  readonly origin: string;
  readonly emailBudget: EmailBudgetConfig;
}

export interface WorkerJobOperations {
  readonly sweepExpiredSuspensionRescores: typeof sweepExpiredSuspensionRescores;
  readonly drainNewsRescoreQueue: typeof drainNewsRescoreQueue;
  readonly recomputeNewsScores: typeof recomputeNewsScores;
  readonly notifyEndedPolls: typeof notifyEndedPolls;
  readonly sendNotificationDigests: typeof sendNotificationDigests;
  readonly pruneOutboxEvents: typeof pruneOutboxEvents;
  readonly pruneExpiredArticleViewDeduplications: typeof pruneExpiredArticleViewDeduplications;
  readonly regenerateInvitations: typeof regenerateInvitations;
  readonly getInvitationAutoDistributionEnabled: typeof getInvitationAutoDistributionEnabled;
  readonly prunePushNotificationTargetsForEndedSessions: typeof prunePushNotificationTargetsForEndedSessions;
}

export interface WorkerJobOptions {
  readonly now?: () => Date;
  readonly operations?: Partial<WorkerJobOperations>;
}

interface WorkerJobErrorLogger {
  error(message: string, properties: Record<string, unknown>): void;
}

const defaultOperations: WorkerJobOperations = {
  sweepExpiredSuspensionRescores,
  drainNewsRescoreQueue,
  recomputeNewsScores,
  notifyEndedPolls,
  sendNotificationDigests,
  pruneOutboxEvents,
  pruneExpiredArticleViewDeduplications,
  regenerateInvitations,
  getInvitationAutoDistributionEnabled,
  prunePushNotificationTargetsForEndedSessions,
};

const newsLogger = getLogger(["hackerspub", "graphql", "news"]);
const pollLogger = getLogger(["hackerspub", "graphql", "poll"]);
const digestLogger = getLogger([
  "hackerspub",
  "graphql",
  "notification-digest",
]);
const outboxLogger = getLogger([
  "hackerspub",
  "graphql",
  "transactional-outbox",
]);
const articleAnalyticsLogger = getLogger([
  "hackerspub",
  "graphql",
  "article-analytics",
]);
const invitationLogger = getLogger([
  "hackerspub",
  "graphql",
  "invitation-distribution",
]);
const pushLogger = getLogger(["hackerspub", "graphql", "push"]);
const schedulerLogger = getLogger([
  "hackerspub",
  "graphql",
  "worker",
  "scheduler",
]);

// Surface slow shutdown early while keeping shared resources available until
// active jobs settle.
export const WORKER_JOB_DRAIN_WARNING_MILLISECONDS = 3_000;

export async function waitForWorkerJobsToDrain(
  drain: () => Promise<void>,
  warningAfterMilliseconds: number,
  warn: () => void,
): Promise<void> {
  const warning = setTimeout(warn, warningAfterMilliseconds);
  try {
    await drain();
  } finally {
    clearTimeout(warning);
  }
}

// One hour. The sweep runs every 5 minutes and only needs to catch activity
// since the previous successful run; queue-backed write paths cover immediate
// rescoring for direct link changes. A 24-hour window became too large under
// production load and hit the statement timeout (GRAPHQL-1P).
const NEWS_SWEEP_ACTIVE_WINDOW_MILLISECONDS = 60 * 60 * 1000;
// Arbitrary fixed id for the advisory lock that serializes the sweep across
// replicas ("news" read as a 32-bit int).
const NEWS_SWEEP_LOCK_KEY = 0x6e657773;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const DIGEST_STALE_TICK_MILLISECONDS = 4 * 60 * 1000;

function utcMinuteOfDay(date: Date): number {
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

function parseUtcMinute(value: string): number {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function getDigestWindow(
  date: Date,
  config: EmailBudgetConfig,
): "normal" | "catchup" | null {
  const minute = utcMinuteOfDay(date);
  const start = parseUtcMinute(config.digestWindowStart);
  const end = parseUtcMinute(config.digestWindowEnd);
  const catchup = parseUtcMinute(config.digestCatchupEnd);
  if (minute >= start && minute < end) return "normal";
  if (minute >= end && minute < catchup) return "catchup";
  return null;
}

function isStaleDigestTick(executedAt: Date, scheduled: Date): boolean {
  return (
    executedAt.getTime() - scheduled.getTime() > DIGEST_STALE_TICK_MILLISECONDS
  );
}

export function createWorkerJobs(
  resources: WorkerJobResources,
  options: WorkerJobOptions = {},
): readonly WorkerJob[] {
  const now = options.now ?? (() => new Date());
  const operations = { ...defaultOperations, ...options.operations };
  const { db, email, emailBudget, emailFrom, kv, origin } = resources;

  async function runPacedDigest(
    frequency: "daily" | "weekly",
    scheduled: Date,
    signal: AbortSignal | undefined,
  ) {
    if (!emailBudget.digestEnabled) return null;
    const executedAt = now();
    if (frequency === "weekly" && executedAt.getUTCDay() !== 1) return null;
    const window = getDigestWindow(executedAt, emailBudget);
    if (window == null) return null;
    if (window === "normal" && isStaleDigestTick(executedAt, scheduled)) {
      return null;
    }
    const periodStart = getNotificationDigestPeriodStart(frequency, scheduled);
    const until = new Date(periodStart.getTime() + 5 * 60 * 1000);
    const result = await operations.sendNotificationDigests({
      db,
      email,
      from: emailFrom,
      origin,
      frequency,
      now: until,
      until,
      limit: emailBudget.digestScanLimit,
      sendLimit: emailBudget.digestSendLimit,
      retryMinutes: emailBudget.digestRetryMinutes,
      maxAttempts: emailBudget.digestMaxAttempts,
      deadline: new Date(
        executedAt.getTime() + emailBudget.digestBatchSeconds * 1000,
      ),
      signal,
    });
    if (result.accountsFailed > 0) {
      digestLogger.warn(
        "Processed {frequency} notification digests with {failed} failure(s).",
        { frequency, failed: result.accountsFailed },
      );
    }
    return result;
  }

  return [
    {
      ...WORKER_JOB_SCHEDULES.recomputeNewsScores,
      async run(scheduled = now()) {
        const activeSince = new Date(
          scheduled.getTime() - NEWS_SWEEP_ACTIVE_WINDOW_MILLISECONDS,
        );
        // Every worker replica fires this cron at the same instant. Run by
        // itself the recompute finishes within the statement timeout, but
        // several replicas queue behind one another's `post_link` row locks.
        // Gate the sweep on a transaction-scoped advisory lock so exactly one
        // replica runs per tick and the rest skip immediately.
        const linksUpdated = await db.transaction(async (tx) => {
          const rows = (await tx.execute(
            sql`select pg_try_advisory_xact_lock(${NEWS_SWEEP_LOCK_KEY}::bigint) as locked`,
          )) as unknown as { locked: boolean }[];
          if (rows[0]?.locked !== true) return null;
          const result = await operations.recomputeNewsScores(tx, {
            activeSince,
          });
          return result.linksUpdated;
        });
        if (linksUpdated == null) {
          newsLogger.debug(
            "News score sweep skipped; another replica holds it.",
          );
        } else {
          newsLogger.debug("News score sweep updated {linksUpdated} link(s).", {
            linksUpdated,
          });
        }
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.drainNewsRescoreQueue,
      async run() {
        // Suspension expiry is lazy, so sweep for newly expired remote
        // suspensions before draining. Each drain leases actors with
        // `for update skip locked`, giving replicas disjoint work without an
        // advisory lock.
        await operations.sweepExpiredSuspensionRescores(db);
        const { actorsProcessed, linksRecomputed } =
          await operations.drainNewsRescoreQueue(db);
        if (actorsProcessed > 0) {
          newsLogger.debug(
            "Drained {actorsProcessed} news rescore(s); recomputed " +
              "{linksRecomputed} link(s).",
            { actorsProcessed, linksRecomputed },
          );
        }
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.notifyEndedPolls,
      async run(scheduled = now()) {
        const { pollsProcessed, notificationsCreated } =
          await operations.notifyEndedPolls(db, { now: scheduled });
        if (pollsProcessed > 0) {
          pollLogger.debug(
            "Notified ended poll results for {pollsProcessed} poll(s); " +
              "created {notificationsCreated} notification(s).",
            { pollsProcessed, notificationsCreated },
          );
        }
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.sendWeeklyNotificationDigests,
      async run(scheduled = now(), signal) {
        const result = await runPacedDigest("weekly", scheduled, signal);
        if (result == null) return;
        digestLogger.debug("Processed weekly notification digests: {result}", {
          result,
        });
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.sendDailyNotificationDigests,
      async run(scheduled = now(), signal) {
        const result = await runPacedDigest("daily", scheduled, signal);
        if (result == null) return;
        digestLogger.debug("Processed daily notification digests: {result}", {
          result,
        });
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.pruneTransactionalOutbox,
      async run(scheduled = now()) {
        const current = scheduled.getTime();
        const deleted = await operations.pruneOutboxEvents(db, {
          completedBefore: new Date(current - DAY_MILLISECONDS),
          failedBefore: new Date(current - 30 * DAY_MILLISECONDS),
        });
        if (deleted > 0) {
          outboxLogger.info("Pruned {deleted} expired outbox event(s).", {
            deleted,
          });
        }
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.pruneArticleViewDeduplications,
      async run(scheduled = now()) {
        const deleted = await operations.pruneExpiredArticleViewDeduplications(
          db,
          scheduled,
        );
        if (deleted > 0) {
          articleAnalyticsLogger.info(
            "Pruned {deleted} expired article view deduplication row(s).",
            { deleted },
          );
        }
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.distributeInvitations,
      async run(scheduled = now()) {
        if (!(await operations.getInvitationAutoDistributionEnabled(db))) {
          invitationLogger.debug(
            "Automatic invitation distribution is disabled; skipping tick {scheduled}.",
            { scheduled },
          );
          return;
        }
        const result = await operations.regenerateInvitations(db, kv, {
          now: scheduled,
          source: "scheduled",
          runKey: `scheduled:${scheduled.toISOString()}`,
        });
        if (result.skipped) {
          invitationLogger.debug(
            "Invitation distribution for tick {scheduled} skipped: {reason}.",
            { scheduled, reason: result.skipReason },
          );
          return;
        }
        invitationLogger.info(
          "Distributed {amount} invitation slot(s) to {accountsAffected} account(s).",
          {
            amount: result.accountsAffected,
            accountsAffected: result.accountsAffected,
          },
        );
      },
    },
    {
      ...WORKER_JOB_SCHEDULES.pruneSessionBoundPushTargets,
      async run() {
        if (kv == null) {
          pushLogger.warn(
            "Skipping session-bound push target pruning; no session store " +
              "is configured.",
          );
          return;
        }
        const { scanned, deleted } =
          await operations.prunePushNotificationTargetsForEndedSessions(db, kv);
        pushLogger.debug(
          "Session-bound push target sweep removed {deleted} of {scanned} " +
            "target(s).",
          { deleted, scanned },
        );
      },
    },
  ];
}

export function createScheduledWorkerJobExecutor(
  jobs: readonly WorkerJob[],
): NonNullable<ContextData["executeScheduledWorkerJob"]> {
  return async (data, execution) => {
    execution.signal.throwIfAborted();
    if (
      data.jobName === "send-daily-notification-digests" ||
      data.jobName === "send-weekly-notification-digests"
    ) {
      schedulerLogger.debug(
        "Ignoring legacy notification digest tick {jobName}; the .v2 job handles it.",
        { jobName: data.jobName },
      );
      return;
    }
    const job = jobs.find((job) => job.name === data.jobName);
    if (job == null)
      throw new TypeError(`Unknown scheduled job ${data.jobName}.`);
    await job.run(new Date(data.scheduled), execution.signal);
    execution.signal.throwIfAborted();
    schedulerLogger.debug(
      "Completed scheduled worker job {jobName} for {scheduled}.",
      {
        jobName: data.jobName,
        scheduled: data.scheduled,
      },
    );
  };
}

export class WorkerJobRunner {
  readonly #active = new Set<Promise<void>>();
  readonly #logger: WorkerJobErrorLogger;

  constructor(logger: WorkerJobErrorLogger = schedulerLogger) {
    this.#logger = logger;
  }

  run(job: WorkerJob, scheduled?: Date): Promise<void> {
    const execution = Promise.resolve()
      .then(() => job.run(scheduled))
      .catch((error) => {
        this.#logger.error("Scheduled worker job {jobName} failed: {error}", {
          jobName: job.name,
          error,
        });
      })
      .finally(() => {
        this.#active.delete(execution);
      });
    this.#active.add(execution);
    return execution;
  }

  async drain(): Promise<void> {
    while (this.#active.size > 0) {
      await Promise.all(this.#active);
    }
  }
}
