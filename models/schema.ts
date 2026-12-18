import { desc, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  bytea,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  json,
  jsonb,
  pgEnum,
  pgSequence,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { Locale } from "./i18n.ts";
import type { Uuid } from "./uuid.ts";

const currentTimestamp = sql`CURRENT_TIMESTAMP`;

export const POST_VISIBILITIES = [
  "public",
  "unlisted",
  "followers",
  "direct",
  "none",
] as const;

export const postVisibilityEnum = pgEnum("post_visibility", POST_VISIBILITIES);

export type PostVisibility = (typeof postVisibilityEnum.enumValues)[number];

export const quotePolicyEnum = pgEnum("quote_policy", [
  "everyone",
  "followers",
  "self",
]);

export type QuotePolicy = (typeof quotePolicyEnum.enumValues)[number];

export const pushNotificationPreviewPolicyEnum = pgEnum(
  "push_notification_preview_policy",
  ["public_only", "all", "none"],
);

export type PushNotificationPreviewPolicy =
  (typeof pushNotificationPreviewPolicyEnum.enumValues)[number];

export const pushNotificationServiceEnum = pgEnum("push_notification_service", [
  "apns",
  "fcm",
  "web_push",
]);

export type PushNotificationService =
  (typeof pushNotificationServiceEnum.enumValues)[number];

/**
 * APNs environment that issued a device token.  Development builds receive
 * sandbox tokens, which only the sandbox APNs host accepts.
 */
export const apnsEnvironmentEnum = pgEnum("apns_environment", [
  "production",
  "sandbox",
]);

export type ApnsEnvironment = (typeof apnsEnvironmentEnum.enumValues)[number];

export const notificationDigestFrequencyEnum = pgEnum(
  "notification_digest_frequency",
  ["daily", "weekly"],
);

export type NotificationDigestFrequency =
  (typeof notificationDigestFrequencyEnum.enumValues)[number];

export const accountKindEnum = pgEnum("account_kind", [
  "personal",
  "organization",
]);

export type AccountKind = (typeof accountKindEnum.enumValues)[number];

export const accountTable = pgTable(
  "account",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    kind: accountKindEnum().notNull().default("personal"),
    username: varchar({ length: 50 }).notNull().unique(),
    oldUsername: varchar("old_username", { length: 50 }),
    emailLoginEnabled: boolean("email_login_enabled").notNull().default(true),
    emailSessionGeneration: integer("email_session_generation")
      .notNull()
      .default(0),
    emailCredentialsChanged: timestamp("email_credentials_changed", {
      withTimezone: true,
    }),
    usernameChanged: timestamp("username_changed", { withTimezone: true }),
    name: varchar({ length: 50 }).notNull(),
    bio: text().notNull(),
    avatarMediumId: uuid("avatar_medium_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => mediumTable.id, { onDelete: "set null" }),
    ogImageKey: text("og_image_key").unique(),
    locales: varchar().array().$type<Locale>(),
    moderator: boolean().notNull().default(false),
    notificationRead: timestamp("notification_read", { withTimezone: true }),
    leftInvitations: integer("left_invitations").notNull(),
    inviterId: uuid("inviter_id")
      .$type<Uuid | null>()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "set null" }),
    hideFromInvitationTree: boolean("hide_from_invitation_tree")
      .notNull()
      .default(false),
    hideForeignLanguages: boolean("hide_foreign_languages")
      .notNull()
      .default(false),
    preferAiSummary: boolean("prefer_ai_summary").notNull().default(true),
    noteVisibility: postVisibilityEnum("note_visibility")
      .notNull()
      .default("public"),
    shareVisibility: postVisibilityEnum("share_visibility")
      .notNull()
      .default("public"),
    quotePolicy: quotePolicyEnum("quote_policy").notNull().default("everyone"),
    pushNotificationPreviewPolicy: pushNotificationPreviewPolicyEnum(
      "push_notification_preview_policy",
    )
      .notNull()
      .default("public_only"),
    notificationEmailDigestDaily: boolean("notification_email_digest_daily")
      .notNull()
      .default(true),
    notificationEmailDigestWeekly: boolean("notification_email_digest_weekly")
      .notNull()
      .default(false),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("account_avatar_medium_id_idx").on(table.avatarMediumId),
    check(
      "account_username_check",
      sql`${table.username} ~ '^[a-z0-9_]{1,50}$'`,
    ),
    check(
      "account_name_check",
      sql`
        char_length(${table.name}) <= 50 AND
        ${table.name} !~ '^[[:space:]]' AND
        ${table.name} !~ '[[:space:]]$'
      `,
    ),
  ],
);

export type Account = typeof accountTable.$inferSelect;
export type NewAccount = typeof accountTable.$inferInsert;

export const accountRecoveryCodeTable = pgTable(
  "account_recovery_code",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    used: timestamp({ withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.codeHash] })],
);

export const notificationDigestDeliveryTable = pgTable(
  "notification_digest_delivery",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    frequency: notificationDigestFrequencyEnum().notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    notificationsCount: integer("notifications_count").notNull(),
    sent: timestamp({ withTimezone: true }),
    sentRecipients: text("sent_recipients")
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    failed: timestamp({ withTimezone: true }),
    error: text(),
    attempts: integer().notNull().default(0),
    available: timestamp({ withTimezone: true }),
    attemptToken: uuid("attempt_token").$type<Uuid>(),
    skipped: timestamp({ withTimezone: true }),
    abandoned: timestamp({ withTimezone: true }),
    skipReason: text("skip_reason"),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({
      columns: [table.accountId, table.frequency, table.periodStart],
    }),
    index("notification_digest_delivery_created_idx").on(table.created),
    index("notification_digest_delivery_candidate_idx").on(
      table.frequency,
      table.periodStart,
      table.available,
      table.sent,
      table.skipped,
      table.abandoned,
    ),
  ],
);

export type NotificationDigestDelivery =
  typeof notificationDigestDeliveryTable.$inferSelect;
export type NewNotificationDigestDelivery =
  typeof notificationDigestDeliveryTable.$inferInsert;

export const authThrottleTable = pgTable(
  "auth_throttle",
  {
    key: text().primaryKey(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer().notNull().default(0),
  },
  (table) => [
    check("auth_throttle_count_check", sql`${table.count} >= 0`),
    index("auth_throttle_window_start_idx").on(table.windowStart),
  ],
);

export type AuthThrottle = typeof authThrottleTable.$inferSelect;

export const EMAIL_PRIORITIES = ["auth", "transactional", "digest"] as const;

export type EmailPriority = (typeof EMAIL_PRIORITIES)[number];

export const emailSendTable = pgTable(
  "email_send",
  {
    id: uuid().primaryKey().defaultRandom(),
    priority: text().$type<EmailPriority>().notNull(),
    admitted: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    submitted: timestamp({ withTimezone: true }),
    accepted: boolean(),
    providerRef: text("provider_ref"),
    finished: timestamp({ withTimezone: true }),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    deliveryFrequency: notificationDigestFrequencyEnum("delivery_frequency"),
    deliveryPeriod: timestamp("delivery_period", { withTimezone: true }),
    recipientHash: text("recipient_hash"),
  },
  (table) => [
    check(
      "email_send_priority_check",
      sql`${table.priority} in ('auth', 'transactional', 'digest')`,
    ),
    index("email_send_admitted_idx").on(table.admitted),
    index("email_send_priority_admitted_idx").on(
      table.priority,
      table.admitted,
    ),
    index("email_send_unresolved_idx")
      .on(table.admitted)
      .where(sql`${table.submitted} is not null and ${table.accepted} is null`),
    uniqueIndex("email_send_digest_recipient_idx")
      .on(
        table.accountId,
        table.deliveryFrequency,
        table.deliveryPeriod,
        table.recipientHash,
      )
      .where(
        sql`${table.priority} = 'digest' and ${table.accepted} is not false`,
      ),
  ],
);

export type EmailSend = typeof emailSendTable.$inferSelect;
export type NewEmailSend = typeof emailSendTable.$inferInsert;

export const emailSendMonthTable = pgTable(
  "email_send_month",
  {
    month: date().notNull(),
    priority: text().$type<EmailPriority>().notNull(),
    sent: integer().notNull().default(0),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.month, table.priority] }),
    check(
      "email_send_month_priority_check",
      sql`${table.priority} in ('auth', 'transactional', 'digest')`,
    ),
    check("email_send_month_sent_check", sql`${table.sent} >= 0`),
  ],
);

export type EmailSendMonth = typeof emailSendMonthTable.$inferSelect;
export type NewEmailSendMonth = typeof emailSendMonthTable.$inferInsert;

export const organizationMemberRoleEnum = pgEnum("organization_member_role", [
  "admin",
  "member",
]);

export type OrganizationMemberRole =
  (typeof organizationMemberRoleEnum.enumValues)[number];

export const organizationMembershipTable = pgTable(
  "organization_membership",
  {
    organizationAccountId: uuid("organization_account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    memberAccountId: uuid("member_account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    role: organizationMemberRoleEnum().notNull().default("member"),
    invitedById: uuid("invited_by_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    accepted: timestamp({ withTimezone: true }),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({
      columns: [table.organizationAccountId, table.memberAccountId],
    }),
    index("organization_membership_member_idx").on(table.memberAccountId),
    index("organization_membership_organization_role_idx").on(
      table.organizationAccountId,
      table.role,
    ),
    check(
      "organization_membership_self_check",
      sql`${table.organizationAccountId} <> ${table.memberAccountId}`,
    ),
  ],
);

export type OrganizationMembership =
  typeof organizationMembershipTable.$inferSelect;
export type NewOrganizationMembership =
  typeof organizationMembershipTable.$inferInsert;

export const organizationConversionRequestTable = pgTable(
  "organization_conversion_request",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    adminAccountId: uuid("admin_account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    accepted: timestamp({ withTimezone: true }),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("organization_conversion_request_admin_idx").on(table.adminAccountId),
    uniqueIndex("organization_conversion_request_pending_account_idx")
      .on(table.accountId)
      .where(isNull(table.accepted)),
    check(
      "organization_conversion_request_self_check",
      sql`${table.accountId} <> ${table.adminAccountId}`,
    ),
  ],
);

export type OrganizationConversionRequest =
  typeof organizationConversionRequestTable.$inferSelect;
export type NewOrganizationConversionRequest =
  typeof organizationConversionRequestTable.$inferInsert;

export const actorTypeEnum = pgEnum("actor_type", [
  "Application",
  "Group",
  "Organization",
  "Person",
  "Service",
]);

export type ActorType = (typeof actorTypeEnum.enumValues)[number];

export const deletedAccountTable = pgTable(
  "deleted_account",
  {
    accountId: uuid("account_id").$type<Uuid>().primaryKey(),
    username: varchar({ length: 50 }).notNull().unique(),
    actorIri: text("actor_iri").notNull().unique(),
    formerType: actorTypeEnum("former_type").notNull().default("Person"),
    deleted: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check(
      "deleted_account_username_check",
      sql`${table.username} ~ '^[a-z0-9_]{1,50}$'`,
    ),
  ],
);

export type DeletedAccount = typeof deletedAccountTable.$inferSelect;
export type NewDeletedAccount = typeof deletedAccountTable.$inferInsert;

export const accountEmailTable = pgTable(
  "account_email",
  {
    email: text().notNull().primaryKey(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    public: boolean().notNull().default(false),
    primary: boolean().notNull().default(false),
    verified: timestamp({ withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    uniqueIndex("idx_account_email_lower_email").on(sql`lower(${table.email})`),
    uniqueIndex("account_email_primary_idx")
      .on(table.accountId)
      .where(sql`${table.primary}`),
    check(
      "account_email_primary_verified_check",
      sql`NOT ${table.primary} OR ${table.verified} IS NOT NULL`,
    ),
  ],
);

export const accountEmailChallengeTable = pgTable(
  "account_email_challenge",
  {
    token: uuid().$type<Uuid>().primaryKey(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").$type<Uuid>().notNull(),
    email: text().notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer().notNull().default(0),
    used: boolean().notNull().default(false),
    expires: timestamp({ withTimezone: true }).notNull(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("account_email_challenge_account_created_idx").on(
      table.accountId,
      table.created,
    ),
    index("account_email_challenge_email_created_idx").on(
      sql`lower(${table.email})`,
      table.created,
    ),
    uniqueIndex("account_email_challenge_active_idx")
      .on(table.accountId)
      .where(sql`NOT ${table.used}`),
  ],
);

export type AccountEmail = typeof accountEmailTable.$inferSelect;
export type NewAccountEmail = typeof accountEmailTable.$inferInsert;

export const passkeyDeviceTypeEnum = pgEnum("passkey_device_type", [
  "singleDevice",
  "multiDevice",
]);

export type PasskeyDeviceType =
  (typeof passkeyDeviceTypeEnum.enumValues)[number];

export const passkeyTransportEnum = pgEnum("passkey_transport", [
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);

export type PasskeyTransport = (typeof passkeyTransportEnum.enumValues)[number];

export const passkeyTable = pgTable(
  "passkey",
  {
    id: text().notNull().primaryKey(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    name: text().notNull(),
    publicKey: bytea("public_key").notNull(),
    webauthnUserId: text("webauthn_user_id").notNull(),
    counter: bigint({ mode: "bigint" }).notNull(),
    deviceType: passkeyDeviceTypeEnum("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: passkeyTransportEnum("transports")
      .array()
      .$type<PasskeyTransport>(),
    lastUsed: timestamp("last_used", { withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index().on(table.accountId),
    index().on(table.webauthnUserId),
    unique().on(table.accountId, table.webauthnUserId),
    check("passkey_name_check", sql`${table.name} !~ '^[[:space:]]*$'`),
  ],
);

export type Passkey = typeof passkeyTable.$inferSelect;
export type NewPasskey = typeof passkeyTable.$inferInsert;

export const accountKeyTypeEnum = pgEnum("account_key_type", [
  "Ed25519",
  "RSASSA-PKCS1-v1_5",
]);

export type AccountKeyType = (typeof accountKeyTypeEnum.enumValues)[number];

export const accountKeyTable = pgTable(
  "account_key",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    type: accountKeyTypeEnum().notNull(),
    public: jsonb().$type<JsonWebKey>().notNull(),
    private: jsonb().$type<JsonWebKey>().notNull(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.type] }),
    check("account_key_public_check", sql`${table.public} IS JSON OBJECT`),
    check("account_key_private_check", sql`${table.private} IS JSON OBJECT`),
  ],
);

export type AccountKey = typeof accountKeyTable.$inferSelect;
export type NewAccountKey = typeof accountKeyTable.$inferInsert;

export const deletedAccountKeyTable = pgTable(
  "deleted_account_key",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => deletedAccountTable.accountId, { onDelete: "cascade" }),
    type: accountKeyTypeEnum().notNull(),
    public: jsonb().$type<JsonWebKey>().notNull(),
    private: jsonb().$type<JsonWebKey>().notNull(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.type] }),
    check(
      "deleted_account_key_public_check",
      sql`jsonb_typeof(${table.public}) = 'object'`,
    ),
    check(
      "deleted_account_key_private_check",
      sql`jsonb_typeof(${table.private}) = 'object'`,
    ),
  ],
);

export type DeletedAccountKey = typeof deletedAccountKeyTable.$inferSelect;
export type NewDeletedAccountKey = typeof deletedAccountKeyTable.$inferInsert;

export const accountLinkIconEnum = pgEnum("account_link_icon", [
  "activitypub",
  "akkoma",
  "bluesky",
  "codeberg",
  "dev",
  "discord",
  "facebook",
  "github",
  "gitlab",
  "hackernews",
  "hollo",
  "instagram",
  "keybase",
  "lemmy",
  "linkedin",
  "lobsters",
  "mastodon",
  "matrix",
  "misskey",
  "pixelfed",
  "pleroma",
  "qiita",
  "reddit",
  "sourcehut",
  "threads",
  "velog",
  "web",
  "wikipedia",
  "x",
  "zenn",
]);

export type AccountLinkIcon = (typeof accountLinkIconEnum.enumValues)[number];

export const accountLinkTable = pgTable(
  "account_link",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    index: smallint().notNull(),
    name: varchar({ length: 50 }).notNull(),
    url: text().notNull(),
    handle: text(),
    icon: accountLinkIconEnum().notNull().default("web"),
    verified: timestamp({ withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.index] }),
    check(
      "account_link_name_check",
      sql`
        char_length(${table.name}) <= 50 AND
        ${table.name} !~ '^[[:space:]]' AND
        ${table.name} !~ '[[:space:]]$'
      `,
    ),
  ],
);

export type AccountLink = typeof accountLinkTable.$inferSelect;
export type NewAccountLink = typeof accountLinkTable.$inferInsert;

export const actorTable = pgTable(
  "actor",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    iri: text().notNull().unique(),
    type: actorTypeEnum().notNull(),
    username: text().notNull(),
    instanceHost: text("instance_host")
      .notNull()
      .references(() => instanceTable.host),
    handleHost: text("handle_host").notNull(),
    handle: text()
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`'@' || ${actorTable.username} || '@' || ${actorTable.handleHost}`,
      ),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .unique()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    name: text(),
    bioHtml: text("bio_html"),
    automaticallyApprovesFollowers: boolean("automatically_approves_followers")
      .notNull()
      .default(false),
    avatarUrl: text("avatar_url"),
    headerUrl: text("header_url"),
    inboxUrl: text("inbox_url").notNull(),
    sharedInboxUrl: text("shared_inbox_url"),
    followersUrl: text("followers_url"),
    featuredUrl: text("featured_url"),
    fieldHtmls: json("field_htmls")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    emojis: jsonb().$type<Record<string, string>>().notNull().default({}),
    tags: jsonb().$type<Record<string, string>>().notNull().default({}),
    sensitive: boolean().notNull().default(false),
    // Moderation sanction state, denormalized from flag_action records
    // (which remain the audit source of truth):
    // - Not sanctioned: suspended IS NULL
    // - Temporary suspension: suspended = start, suspendedUntil = end
    // - Permanent suspension (ban) for local actors, or permanent federation
    //   block for remote actors: suspended set, suspendedUntil IS NULL
    // Whether a sanction is *currently* active is always determined by
    // comparing against the current time (lazy expiry; no cron):
    // suspended <= now AND (suspendedUntil IS NULL OR suspendedUntil > now).
    suspended: timestamp({ withTimezone: true }),
    suspendedUntil: timestamp("suspended_until", { withTimezone: true }),
    successorId: uuid("successor_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => actorTable.id, { onDelete: "set null" }),
    aliases: text()
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    followeesCount: integer("followees_count").notNull().default(0),
    followersCount: integer("followers_count").notNull().default(0),
    postsCount: integer("posts_count").notNull().default(0),
    url: text(),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    published: timestamp({ withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    unique().on(table.username, table.instanceHost),
    index("idx_actor_remote_suspended_until").on(table.suspendedUntil)
      .where(sql`
        ${table.accountId} IS NULL AND ${table.suspendedUntil} IS NOT NULL
      `),
    index("idx_actor_url").on(table.url).where(isNotNull(table.url)),
    index("idx_actor_aliases_gin").using("gin", table.aliases),
    check("actor_username_check", sql`${table.username} NOT LIKE '%@%'`),
    // Collection sizes are counts, so they can never be negative.  Remote
    // actors' counts are cached values adjusted by deltas, which drifted below
    // zero before (https://github.com/hackers-pub/hackerspub/issues/394);
    // writers clamp their values, and these checks are the last line of
    // defense against a regression:
    check("actor_followees_count_check", sql`${table.followeesCount} >= 0`),
    check("actor_followers_count_check", sql`${table.followersCount} >= 0`),
    check("actor_posts_count_check", sql`${table.postsCount} >= 0`),
    check(
      "actor_suspended_check",
      sql`
        ${table.suspendedUntil} IS NULL OR (
          ${table.suspended} IS NOT NULL AND
          ${table.suspendedUntil} > ${table.suspended}
        )
      `,
    ),
  ],
);

export type Actor = typeof actorTable.$inferSelect;
export type NewActor = typeof actorTable.$inferInsert;

// A write to this row serializes remote actor claims even when the handle has
// no holder yet or a caller is using PostgreSQL's REPEATABLE READ isolation.
export const actorHandleWriteLockTable = pgTable("actor_handle_write_lock", {
  key: text().primaryKey(),
});

export const followingTable = pgTable(
  "following",
  {
    iri: text().notNull().primaryKey(),
    followerId: uuid("follower_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    followeeId: uuid("followee_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    accepted: timestamp({ withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    unique().on(table.followerId, table.followeeId),
    index().on(table.followerId),
  ],
);

export type Following = typeof followingTable.$inferSelect;
export type NewFollowing = typeof followingTable.$inferInsert;

export const hashtagFollowingTable = pgTable(
  "hashtag_following",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    tag: text().notNull(),
    pinned: boolean().notNull().default(false),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.tag] }),
    index().on(table.tag, table.accountId),
  ],
);

export type HashtagFollowing = typeof hashtagFollowingTable.$inferSelect;
export type NewHashtagFollowing = typeof hashtagFollowingTable.$inferInsert;

export const blockingTable = pgTable(
  "blocking",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    iri: text().notNull().unique(),
    blockerId: uuid("blocker_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    blockeeId: uuid("blockee_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    unique().on(table.blockerId, table.blockeeId),
    index().on(table.blockeeId),
    check(
      "blocking_blocker_blockee_check",
      sql`${table.blockerId} != ${table.blockeeId}`,
    ),
  ],
);

export type Blocking = typeof blockingTable.$inferSelect;
export type NewBlocking = typeof blockingTable.$inferInsert;

export const mutingTable = pgTable(
  "muting",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    muterId: uuid("muter_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    muteeId: uuid("mutee_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    unique().on(table.muterId, table.muteeId),
    index().on(table.muteeId),
    check(
      "muting_muter_mutee_check",
      sql`${table.muterId} != ${table.muteeId}`,
    ),
  ],
);

export type Muting = typeof mutingTable.$inferSelect;
export type NewMuting = typeof mutingTable.$inferInsert;

export const relaySubscriptionTable = pgTable("relay_subscription", {
  id: uuid().$type<Uuid>().primaryKey(),
  actorId: uuid("actor_id")
    .$type<Uuid>()
    .notNull()
    .unique()
    .references(() => actorTable.id, { onDelete: "cascade" }),
  followIri: text("follow_iri").notNull().unique(),
  accepted: timestamp({ withTimezone: true }),
  created: timestamp({ withTimezone: true })
    .notNull()
    .default(currentTimestamp),
});

export type RelaySubscription = typeof relaySubscriptionTable.$inferSelect;
export type NewRelaySubscription = typeof relaySubscriptionTable.$inferInsert;

export const instanceTable = pgTable(
  "instance",
  {
    host: text().primaryKey(),
    software: text(),
    softwareVersion: text("software_version"),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [check("instance_host_check", sql`${table.host} NOT LIKE '%@%'`)],
);

export type Instance = typeof instanceTable.$inferSelect;
export type NewInstance = typeof instanceTable.$inferInsert;

/**
 * How the starting text of a private translation draft came to be.
 *
 * `human` means the translator wrote it themselves (or started from an empty
 * draft). `llm` means it was seeded from an automatic translation, so the
 * eventual published version must be identified as AI-assisted. `unknown`
 * preserves uncertainty when a translation was reopened from a legacy
 * published version whose provenance cannot be established.
 */
export const articleTranslationDraftProvenanceEnum = pgEnum(
  "article_translation_draft_provenance",
  ["human", "llm", "unknown"],
);

export type ArticleTranslationDraftProvenance =
  (typeof articleTranslationDraftProvenanceEnum.enumValues)[number];

/**
 * How a published article content version was produced.
 *
 * `human` is a person-supplied translation, `llm` is an unreviewed automatic
 * translation, `llm_reviewed` is a human-managed version that started from an
 * automatic draft, and `unknown` is a protected legacy classification for rows
 * whose provenance cannot be established. The distinction is stored explicitly
 * rather than inferred from `translatorId IS NULL`, so a deleted account never
 * turns human work into an automatic translation and LLM jobs can refuse to
 * overwrite anything that is not `llm`.
 */
export const articleContentProvenanceEnum = pgEnum(
  "article_content_provenance",
  ["human", "llm", "llm_reviewed", "unknown"],
);

export type ArticleContentProvenance =
  (typeof articleContentProvenanceEnum.enumValues)[number];

export const articleDraftTable = pgTable(
  "article_draft",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    // The account that owns (and shares) this draft. It is a personal account
    // for private drafts, or an organization account for shared drafts.
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    // The individual who created the draft. This is an editing record, not an
    // author credit, and it never changes once set. It is `null` for legacy
    // rows whose creator is unknown, or after the creator's account is deleted.
    creatorId: uuid("creator_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    title: text().notNull(),
    content: text().notNull(),
    // The original language of this draft, chosen early enough that translation
    // drafts can be added before the article is published. It is `null` on
    // legacy rows until their next save, which records it. It is not the same
    // as a published `article_content.language`: this is the language of the
    // working original.
    language: varchar(),
    tags: text()
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    // Optimistic concurrency token. Every successful content update increments
    // it, and clients must echo the revision they are editing from so that a
    // concurrent save is reported as a conflict instead of overwriting.
    revision: integer().notNull().default(1),
    // Authoritative pointer to the snapshot matching this draft's current
    // title/body/language. Written by `recordDraftRevision()` while the draft
    // row is locked, so "which revision is current" never depends on
    // timestamp ordering (`CURRENT_TIMESTAMP` is transaction start time and
    // can invert against lock acquisition order). `null` means the draft has
    // no snapshot yet, which reads as an unknown baseline rather than as a
    // guess at the newest row.
    currentRevisionId: uuid("current_revision_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => articleSourceRevisionTable.id, {
        onDelete: "set null",
      }),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("article_draft_account_updated_idx").on(
      table.accountId,
      table.updated,
    ),
    index("article_draft_creator_id_idx").on(table.creatorId),
    index("article_draft_current_revision_idx").on(table.currentRevisionId),
  ],
);

export type ArticleDraft = typeof articleDraftTable.$inferSelect;
export type NewArticleDraft = typeof articleDraftTable.$inferInsert;

/**
 * An immutable snapshot of an original article's title and Markdown body.
 *
 * A revision belongs to a draft before publication and to a published
 * `article_source` afterwards; publication re-points the same row (changing
 * `articleDraftId` to `null` and `sourceId` to the new source) so snapshot IDs
 * stay stable. This lets a translator keep the exact baseline they read even
 * after the original has moved on. Only a real title/body change creates a new
 * row; metadata-only and no-op saves reuse the current one.
 *
 * Retention: snapshots are never pruned. They are private editing data,
 * readable only by accounts authorized to edit the owning draft or article,
 * they move to the article source (keeping their IDs) at first publication,
 * and they are removed only when that draft or article is deleted, through
 * the `ON DELETE CASCADE` on both owner columns. Nothing else deletes them,
 * so a translation's baseline stays resolvable for the lifetime of its
 * article.
 */
export const articleSourceRevisionTable = pgTable(
  "article_source_revision",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    articleDraftId: uuid("article_draft_id")
      .$type<Uuid>()
      .references(() => articleDraftTable.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .$type<Uuid>()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    // The original language at snapshot time. Kept on the revision so a
    // baseline keeps its language even if the draft language later changes.
    language: varchar().notNull(),
    title: text().notNull(),
    content: text().notNull(),
    // The article object's ActivityPub reference timestamp (`updated`, or
    // `published` when never updated) immediately before a newer title/body
    // revision replaced this one as the public original. It is the last
    // `sourceUpdated` value peers were told for translations current against
    // this revision, so a translation that becomes stale keeps federating
    // exactly that value (FEP-22cd). `null` while this revision is current,
    // for revisions that were never public, and for revisions superseded
    // before this column existed.
    publicUntil: timestamp("public_until", { withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check(
      "article_source_revision_owner_check",
      sql`(${table.articleDraftId} IS NULL) <> (${table.sourceId} IS NULL)`,
    ),
    index("article_source_revision_draft_idx").on(
      table.articleDraftId,
      table.created,
      table.id,
    ),
    index("article_source_revision_source_idx").on(
      table.sourceId,
      table.created,
      table.id,
    ),
  ],
);

export type ArticleSourceRevision =
  typeof articleSourceRevisionTable.$inferSelect;
export type NewArticleSourceRevision =
  typeof articleSourceRevisionTable.$inferInsert;

/**
 * A private, language-specific translation of an article draft or of an
 * already-published article.
 *
 * Before publication the row hangs off the original draft (`articleDraftId`);
 * first publication re-points every translation draft of the original draft to
 * the resulting `article_source` in one update, so unselected drafts survive
 * the deletion of the original drafting record. `translatorId` is the public
 * translator credit and never changes merely because someone else saves.
 * `provenance` describes the starting text, and `sourceRevisionId` is the
 * original revision the translator actually read (never advanced implicitly by
 * a later save).
 */
export const articleTranslationDraftTable = pgTable(
  "article_translation_draft",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    articleDraftId: uuid("article_draft_id")
      .$type<Uuid>()
      .references(() => articleDraftTable.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .$type<Uuid>()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    language: varchar().notNull(),
    title: text().notNull().default(""),
    content: text().notNull().default(""),
    translatorId: uuid("translator_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    provenance: articleTranslationDraftProvenanceEnum()
      .notNull()
      .default("human"),
    sourceRevisionId: uuid("source_revision_id")
      .$type<Uuid>()
      .references(() => articleSourceRevisionTable.id, {
        onDelete: "set null",
      }),
    // The individual who last confirmed this draft against the source revision
    // in `sourceRevisionId`, either by acknowledging that no translation
    // change was needed or by publishing it against a reviewed revision. This
    // is an editing record, never a public credit: it is deliberately separate
    // from `translatorId`, and it becomes `null` when that account is deleted
    // while `reviewed` keeps the fact that a review happened.
    //
    // `reviewed` likewise outlives `sourceRevisionId`: that column is
    // `ON DELETE SET NULL`, so losing the snapshot leaves a row that was
    // reviewed against a baseline nobody can resolve any more, which reads as
    // an unknown baseline. Requiring the two together would instead make the
    // snapshot's deletion fail.
    reviewerId: uuid("reviewer_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    reviewed: timestamp({ withTimezone: true }),
    // The translation draft revision that was last published, if any. Compared
    // with `revision` to distinguish PUBLISHED from PUBLISHED_WITH_CHANGES.
    publishedRevision: integer("published_revision"),
    // Optimistic concurrency token, independent per language.
    revision: integer().notNull().default(1),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check(
      "article_translation_draft_owner_check",
      sql`(${table.articleDraftId} IS NULL) <> (${table.sourceId} IS NULL)`,
    ),
    check(
      "article_translation_draft_review_check",
      sql`${table.reviewerId} IS NULL OR ${table.reviewed} IS NOT NULL`,
    ),
    unique("article_translation_draft_draft_language_unique").on(
      table.articleDraftId,
      table.language,
    ),
    unique("article_translation_draft_source_language_unique").on(
      table.sourceId,
      table.language,
    ),
    index("article_translation_draft_draft_idx").on(
      table.articleDraftId,
      table.updated,
    ),
    index("article_translation_draft_source_idx").on(
      table.sourceId,
      table.updated,
    ),
  ],
);

export type ArticleTranslationDraft =
  typeof articleTranslationDraftTable.$inferSelect;
export type NewArticleTranslationDraft =
  typeof articleTranslationDraftTable.$inferInsert;

export const articleSourceTable = pgTable(
  "article_source",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    publishedYear: smallint("published_year")
      .notNull()
      .default(sql`EXTRACT(year FROM CURRENT_TIMESTAMP)`),
    slug: varchar({ length: 128 }).notNull(),
    tags: text()
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    allowLlmTranslation: boolean("allow_llm_translation")
      .notNull()
      .default(false),
    quotePolicy: quotePolicyEnum("quote_policy").notNull().default("everyone"),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    published: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    unique().on(table.accountId, table.publishedYear, table.slug),
    check(
      "article_source_published_year_check",
      sql`${table.publishedYear} = EXTRACT(year FROM ${table.published})`,
    ),
  ],
);

export type ArticleSource = typeof articleSourceTable.$inferSelect;
export type NewArticleSource = typeof articleSourceTable.$inferInsert;

export const articleContentTable = pgTable(
  "article_content",
  {
    sourceId: uuid("source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    language: varchar().notNull(),
    title: text().notNull(),
    summary: text(),
    summaryStarted: timestamp("summary_started", { withTimezone: true }),
    summaryUnnecessary: boolean("summary_unnecessary").notNull().default(false),
    content: text().notNull(),
    ogImageKey: text("og_image_key").unique(),
    originalLanguage: varchar("original_language"),
    translatorId: uuid("translator_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    translationRequesterId: uuid("translation_requester_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    // The credited translator's account ID once that account has been
    // deleted. Account deletion moves `translatorId` here in the same
    // statement that nulls it, so federation can keep naming the same actor
    // IRI (which now dereferences to its `Tombstone`) instead of silently
    // dropping the credit and changing how peers classify the translation.
    // Any publication that sets a new credit clears it.
    deletedTranslatorId: uuid("deleted_translator_id").$type<Uuid>(),
    // How this version was produced. `null` on original-language rows; always
    // set on translated rows (enforced by a check). Stored explicitly so that
    // deleting a translator account does not relabel the content as automatic.
    provenance: articleContentProvenanceEnum("provenance"),
    // The source revision this version corresponds to: for the original row the
    // current published revision, for a translation the revision it was
    // reviewed against. `null` marks an unknown legacy baseline.
    sourceRevisionId: uuid("source_revision_id")
      .$type<Uuid>()
      .references(() => articleSourceRevisionTable.id, {
        onDelete: "set null",
      }),
    // The individual who last confirmed this published version against the
    // source revision in `sourceRevisionId`. Set by an explicit "no
    // translation changes needed" acknowledgement, or by publishing a
    // translation against a revision the publisher was shown. It is an
    // editing record, not a credit: `translatorId` remains the public
    // translator, and a deleted reviewer account leaves `reviewed` intact.
    // `reviewed` also outlives `sourceRevisionId`, which is
    // `ON DELETE SET NULL`; see the matching column on
    // `article_translation_draft`.
    reviewerId: uuid("reviewer_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    reviewed: timestamp({ withTimezone: true }),
    // Identity of the in-flight automatic translation job. Rotated on
    // acquisition and reclaim so a late worker cannot overwrite human work.
    translationJobToken: uuid("translation_job_token").$type<Uuid>(),
    beingTranslated: boolean("being_translated").notNull().default(false),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    published: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.sourceId, table.language] }),
    foreignKey({
      columns: [table.sourceId, table.originalLanguage],
      foreignColumns: [table.sourceId, table.language],
    }).onDelete("cascade"),
    foreignKey({
      name: "article_content_deleted_translator_id_fkey",
      columns: [table.deletedTranslatorId],
      foreignColumns: [deletedAccountTable.accountId],
    }).onDelete("set null"),
    check(
      "article_content_original_language_check",
      sql`${table.originalLanguage} IS NOT NULL OR (
        ${table.translatorId} IS NULL AND
        ${table.translationRequesterId} IS NULL AND
        ${table.provenance} IS NULL
      )`,
    ),
    check(
      "article_content_translator_translation_requester_id_check",
      sql`${table.translatorId} IS NULL OR ${table.translationRequesterId} IS NULL`,
    ),
    check(
      "article_content_being_translated_check",
      sql`NOT ${table.beingTranslated} OR (${table.originalLanguage} IS NOT NULL)`,
    ),
    check(
      "article_content_provenance_check",
      sql`${table.originalLanguage} IS NULL OR ${table.provenance} IS NOT NULL`,
    ),
    check(
      "article_content_review_check",
      sql`(
        ${table.originalLanguage} IS NOT NULL
        OR (${table.reviewerId} IS NULL AND ${table.reviewed} IS NULL)
      )
        AND (${table.reviewerId} IS NULL OR ${table.reviewed} IS NOT NULL)`,
    ),
    uniqueIndex("article_content_single_original_idx")
      .on(table.sourceId)
      .where(isNull(table.originalLanguage)),
  ],
);

export type ArticleContent = typeof articleContentTable.$inferSelect;
export type NewArticleContent = typeof articleContentTable.$inferInsert;

export const ARTICLE_REFERRER_CATEGORIES = [
  "hackers_pub",
  "search",
  "fediverse",
  "other_external",
  "direct_or_unknown",
] as const;

export const articleReferrerCategoryEnum = pgEnum(
  "article_referrer_category",
  ARTICLE_REFERRER_CATEGORIES,
);

export type ArticleReferrerCategory =
  (typeof articleReferrerCategoryEnum.enumValues)[number];

export const ARTICLE_DELIVERY_CHANNELS = ["direct", "relay"] as const;

export const articleDeliveryChannelEnum = pgEnum(
  "article_delivery_channel",
  ARTICLE_DELIVERY_CHANNELS,
);

export type ArticleDeliveryChannel =
  (typeof articleDeliveryChannelEnum.enumValues)[number];

export const ARTICLE_DELIVERY_STATUSES = [
  "pending",
  "accepted",
  "failed",
] as const;

export const articleDeliveryStatusEnum = pgEnum(
  "article_delivery_status",
  ARTICLE_DELIVERY_STATUSES,
);

export type ArticleDeliveryStatus =
  (typeof articleDeliveryStatusEnum.enumValues)[number];

export const articleViewDeduplicationTable = pgTable(
  "article_view_deduplication",
  {
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    tokenHash: bytea("token_hash").notNull(),
    expires: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.articleSourceId, table.tokenHash] }),
    index().on(table.expires),
    check(
      "article_view_deduplication_token_hash_check",
      sql`octet_length(${table.tokenHash}) = 32`,
    ),
  ],
);

export type ArticleViewDeduplication =
  typeof articleViewDeduplicationTable.$inferSelect;
export type NewArticleViewDeduplication =
  typeof articleViewDeduplicationTable.$inferInsert;

export const articleViewDailyTable = pgTable(
  "article_view_daily",
  {
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    day: date({ mode: "date" }).notNull(),
    views: integer().notNull().default(0),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.articleSourceId, table.day] }),
    check("article_view_daily_views_check", sql`${table.views} >= 0`),
  ],
);

export type ArticleViewDaily = typeof articleViewDailyTable.$inferSelect;
export type NewArticleViewDaily = typeof articleViewDailyTable.$inferInsert;

export const articleViewLanguageDailyTable = pgTable(
  "article_view_language_daily",
  {
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    day: date({ mode: "date" }).notNull(),
    language: varchar().notNull(),
    original: boolean().notNull(),
    views: integer().notNull().default(0),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({
      columns: [
        table.articleSourceId,
        table.day,
        table.language,
        table.original,
      ],
    }),
    check("article_view_language_daily_views_check", sql`${table.views} >= 0`),
  ],
);

export type ArticleViewLanguageDaily =
  typeof articleViewLanguageDailyTable.$inferSelect;
export type NewArticleViewLanguageDaily =
  typeof articleViewLanguageDailyTable.$inferInsert;

export const articleViewReferrerDailyTable = pgTable(
  "article_view_referrer_daily",
  {
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    day: date({ mode: "date" }).notNull(),
    category: articleReferrerCategoryEnum().notNull(),
    domain: text().notNull().default(""),
    views: integer().notNull().default(0),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({
      columns: [table.articleSourceId, table.day, table.category, table.domain],
    }),
    check(
      "article_view_referrer_daily_domain_check",
      sql`CASE
        WHEN ${table.category} = 'other_external'
          THEN ${table.domain} <> ''
        ELSE ${table.domain} = ''
      END`,
    ),
    check("article_view_referrer_daily_views_check", sql`${table.views} >= 0`),
  ],
);

export type ArticleViewReferrerDaily =
  typeof articleViewReferrerDailyTable.$inferSelect;
export type NewArticleViewReferrerDaily =
  typeof articleViewReferrerDailyTable.$inferInsert;

export const articlePublicationAnalyticsTable = pgTable(
  "article_publication_analytics",
  {
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .primaryKey()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    createActivityIri: text("create_activity_iri").notNull().unique(),
    remoteFollowers: integer("remote_followers").notNull(),
    published: timestamp({ withTimezone: true }).notNull(),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check(
      "article_publication_analytics_remote_followers_check",
      sql`${table.remoteFollowers} >= 0`,
    ),
  ],
);

export type ArticlePublicationAnalytics =
  typeof articlePublicationAnalyticsTable.$inferSelect;
export type NewArticlePublicationAnalytics =
  typeof articlePublicationAnalyticsTable.$inferInsert;

export const articleDeliveryEventTable = pgTable(
  "article_delivery_event",
  {
    messageId: text("message_id").primaryKey(),
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    channel: articleDeliveryChannelEnum().notNull(),
    serverKey: bytea("server_key").notNull(),
    status: articleDeliveryStatusEnum().notNull().default("pending"),
    attempted: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index().on(table.articleSourceId, table.channel, table.serverKey),
    check(
      "article_delivery_event_server_key_check",
      sql`octet_length(${table.serverKey}) = 32`,
    ),
  ],
);

export type ArticleDeliveryEvent =
  typeof articleDeliveryEventTable.$inferSelect;
export type NewArticleDeliveryEvent =
  typeof articleDeliveryEventTable.$inferInsert;

export const noteSourceTable = pgTable("note_source", {
  id: uuid().$type<Uuid>().primaryKey(),
  accountId: uuid("account_id")
    .$type<Uuid>()
    .notNull()
    .references(() => accountTable.id, { onDelete: "cascade" }),
  visibility: postVisibilityEnum().notNull().default("public"),
  quotePolicy: quotePolicyEnum("quote_policy").notNull().default("everyone"),
  content: text().notNull(),
  language: varchar().notNull(),
  updated: timestamp({ withTimezone: true })
    .notNull()
    .default(currentTimestamp),
  published: timestamp({ withTimezone: true })
    .notNull()
    .default(currentTimestamp),
});

export type NoteSource = typeof noteSourceTable.$inferSelect;
export type NewNoteSource = typeof noteSourceTable.$inferInsert;

export const mediumTypeEnum = pgEnum("medium_type", [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export type MediumType = (typeof mediumTypeEnum.enumValues)[number];

export function isMediumType(value: unknown): value is MediumType {
  return mediumTypeEnum.enumValues.includes(value as MediumType);
}

export const mediumTable = pgTable(
  "medium",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    key: text().notNull().unique(),
    type: mediumTypeEnum().notNull(),
    contentHash: text("content_hash").unique(),
    width: integer(),
    height: integer(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check(
      "medium_width_height_check",
      sql`
        CASE
          WHEN ${table.width} IS NULL THEN ${table.height} IS NULL
          ELSE ${table.height} IS NOT NULL AND
               ${table.width} > 0 AND ${table.height} > 0
        END
      `,
    ),
  ],
);

export type Medium = typeof mediumTable.$inferSelect;
export type NewMedium = typeof mediumTable.$inferInsert;

export const noteSourceMediumTable = pgTable(
  "note_source_medium",
  {
    sourceId: uuid("note_source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => noteSourceTable.id, { onDelete: "cascade" }),
    index: smallint().notNull(),
    mediumId: uuid("medium_id")
      .$type<Uuid>()
      .notNull()
      .references(() => mediumTable.id, { onDelete: "restrict" }),
    alt: text().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sourceId, table.index] }),
    index("note_source_medium_medium_id_idx").on(table.mediumId),
    check("note_source_medium_index_check", sql`${table.index} >= 0`),
  ],
);

export type NoteSourceMedium = typeof noteSourceMediumTable.$inferSelect;
export type NewNoteSourceMedium = typeof noteSourceMediumTable.$inferInsert;

export const postTypeEnum = pgEnum("post_type", [
  "Article",
  "Note",
  "Question",
]);

export type PostType = (typeof postTypeEnum.enumValues)[number];

export const postAttributionModeEnum = pgEnum("post_attribution_mode", [
  "acting_account_only",
  "acting_account_with_viewer",
]);

export type PostAttributionMode =
  (typeof postAttributionModeEnum.enumValues)[number];

export const quoteTargetStateEnum = pgEnum("quote_target_state", [
  "pending",
  "denied",
]);

export type QuoteTargetState = (typeof quoteTargetStateEnum.enumValues)[number];

export type Emoji = string; // TODO: use a better type

export const postTable = pgTable(
  "post",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    iri: text().notNull().unique(),
    type: postTypeEnum().notNull(),
    visibility: postVisibilityEnum().notNull().default("unlisted"),
    quotePolicy: quotePolicyEnum("quote_policy").notNull().default("everyone"),
    quoteRequestPolicy: quotePolicyEnum("quote_request_policy"),
    actorId: uuid("actor_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .unique()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    noteSourceId: uuid("note_source_id")
      .$type<Uuid>()
      .unique()
      .references(() => noteSourceTable.id, { onDelete: "cascade" }),
    sharedPostId: uuid("shared_post_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => postTable.id, { onDelete: "cascade" }),
    replyTargetId: uuid("reply_target_id").$type<Uuid>(),
    // The composite foreign key is declared in SQL. Drizzle cannot express
    // ON DELETE SET NULL for just the ID column.
    replyTargetIri: text("reply_target_iri"),
    quotedPostId: uuid("quoted_post_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => postTable.id, { onDelete: "set null" }),
    quoteAuthorizationIri: text("quote_authorization_iri"),
    quoteTargetState: quoteTargetStateEnum("quote_target_state"),
    name: text(),
    summary: text(),
    contentHtml: text("content_html").notNull(),
    language: varchar(),
    tags: jsonb().$type<Record<string, string>>().notNull().default({}),
    relayedTags: text("relayed_tags")
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    emojis: jsonb().$type<Record<string, string>>().notNull().default({}),
    sensitive: boolean().notNull().default(false),
    // When a moderator censors the post (flag_action of type 'censor'), this
    // is set to the censorship time.  Censored posts are excluded from
    // timelines, search, and news, but their permalinks remain accessible
    // and show a censorship notice instead of the content.
    censored: timestamp({ withTimezone: true }),
    repliesCount: integer("replies_count").notNull().default(0),
    sharesCount: integer("shares_count").notNull().default(0),
    quotesCount: integer("quotes_count").notNull().default(0),
    reactionsCounts: jsonb("reactions_counts")
      .$type<Record<Emoji | Uuid, number>>()
      .notNull()
      .default({}),
    reactionsCount: integer("reactions_count")
      .notNull()
      .generatedAlwaysAs(
        (): SQL => sql`json_sum_object_values(${postTable.reactionsCounts})`,
      ),
    linkId: uuid("link_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => postLinkTable.id, {
        onDelete: "restrict",
      }),
    linkUrl: text("link_url"),
    url: text(),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    published: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    unique().on(table.id, table.actorId),
    unique().on(table.actorId, table.sharedPostId),
    uniqueIndex("idx_post_id_iri").on(table.id, table.iri),
    check(
      "post_article_source_id_check",
      sql`${table.type} = 'Article' OR ${table.articleSourceId} IS NULL`,
    ),
    check(
      "post_note_source_id_check",
      sql`${table.type} IN ('Note', 'Question') OR ${table.noteSourceId} IS NULL`,
    ),
    check(
      "post_reply_target_iri_check",
      sql`${table.replyTargetId} IS NULL OR ${table.replyTargetIri} IS NOT NULL`,
    ),
    check(
      "post_share_reply_target_check",
      sql`${table.sharedPostId} IS NULL OR
          (${table.replyTargetId} IS NULL AND ${table.replyTargetIri} IS NULL)`,
    ),
    check(
      "post_reactions_acounts_check",
      sql`${table.reactionsCounts} IS JSON OBJECT`,
    ),
    check(
      "post_link_id_check",
      sql`(${table.linkId} IS NULL) = (${table.linkUrl} IS NULL)`,
    ),
    index("idx_post_visibility_published").on(
      table.visibility,
      desc(table.published),
    ),
    index("idx_post_actor_id_published").on(
      table.actorId,
      desc(table.published),
    ),
    index("idx_post_actor_id_updated").on(table.actorId, desc(table.updated)),
    index("idx_post_link_url_hash")
      .using("hash", table.linkUrl)
      .where(isNotNull(table.linkUrl)),
    // Bound latest-link lookups even when many posts share one authored URL.
    // Hash the unbounded URL to avoid B-tree entry-size limits, and retain
    // exact URL equality in queries so hash collisions cannot match a link.
    index("idx_post_link_url_latest")
      .on(sql`md5(${table.linkUrl})`, desc(table.updated))
      .where(isNotNull(table.linkUrl)),
    // URL search only performs equality lookups. A hash index avoids the
    // B-tree entry-size limit for unbounded remote URLs while keeping null
    // rows out of the index.
    index("idx_post_url_hash")
      .using("hash", table.url)
      .where(isNotNull(table.url)),
    index("idx_post_outbox_actor_id_id").on(table.actorId, desc(table.id))
      .where(sql`
        ${table.censored} IS NULL
        AND ${table.visibility} IN ('public', 'unlisted')
      `),
    index("idx_post_actor_id_published_ms")
      .on(
        table.actorId,
        sql`(${table.published}::timestamptz(3)) desc`,
        desc(table.id),
      )
      .where(isNull(table.sharedPostId)),
    index().on(table.replyTargetId),
    index("post_shared_post_id_index")
      .on(table.sharedPostId)
      .where(isNotNull(table.sharedPostId)),
    index("post_quoted_post_id_index")
      .on(table.quotedPostId)
      .where(isNotNull(table.quotedPostId)),
    index("post_quote_authorization_iri_index")
      .on(table.quoteAuthorizationIri)
      .where(isNotNull(table.quoteAuthorizationIri)),
    index("idx_post_note_source_published")
      .on(desc(table.published))
      .where(isNotNull(table.noteSourceId)),
    index("idx_post_article_source_published")
      .on(desc(table.published))
      .where(isNotNull(table.articleSourceId)),
    index("idx_post_public_local_note_published").on(
      table.visibility,
      sql`(${table.published}::timestamptz(3)) desc`,
      desc(table.id),
      table.language,
    ).where(sql`
        ${table.replyTargetId} IS NULL
        AND ${table.noteSourceId} IS NOT NULL
      `),
    index("idx_post_public_local_article_published").on(
      table.visibility,
      sql`(${table.published}::timestamptz(3)) desc`,
      desc(table.id),
      table.language,
    ).where(sql`
        ${table.replyTargetId} IS NULL
        AND ${table.articleSourceId} IS NOT NULL
      `),
    index("idx_post_public_local_published").on(
      table.visibility,
      sql`(${table.published}::timestamptz(3)) desc`,
      desc(table.id),
      table.language,
    ).where(sql`
        ${table.replyTargetId} IS NULL
        AND (
          ${table.noteSourceId} IS NOT NULL
          OR ${table.articleSourceId} IS NOT NULL
          OR ${table.sharedPostId} IS NOT NULL
        )
      `),
    index("idx_post_actor_shared_published_ms").on(
      table.actorId,
      sql`(${table.published}::timestamptz(3)) desc`,
      desc(table.id),
    ).where(sql`
        ${table.replyTargetId} IS NULL
        AND ${table.sharedPostId} IS NOT NULL
      `),
    index("idx_post_public_top_level_published")
      .on(
        table.visibility,
        sql`(${table.published}::timestamptz(3)) desc`,
        desc(table.id),
        table.language,
      )
      .where(sql`${table.replyTargetId} IS NULL`),
    index("idx_post_public_top_level_candidate")
      .on(
        table.visibility,
        sql`(${table.published}::timestamptz(3)) desc`,
        desc(table.id),
        table.published,
        table.censored,
        table.actorId,
        table.sharedPostId,
      )
      .where(sql`${table.replyTargetId} IS NULL`),
    // Keyword search in models/search.ts uses `contentHtml ILIKE '%kw%'`,
    // and a leading-wildcard ILIKE bypasses any B-tree index. The pg_trgm
    // GIN index makes that pattern indexable; the migration also enables
    // the extension.
    index("idx_post_content_html_trgm").using(
      "gin",
      table.contentHtml.op("gin_trgm_ops"),
    ),
    // Hashtag search in models/search.ts uses the JSONB `?` operator
    // (key existence). Without a GIN index this causes a full table scan and
    // statement timeouts on large datasets.
    index("idx_post_tags_gin").using("gin", table.tags),
    index("idx_post_link_id_censored_actor_id")
      .on(table.linkId, table.censored, table.actorId)
      .where(isNotNull(table.linkId)),
    // Support the news-score recompute (models/news.ts) with partial indexes
    // over just the "sharing" posts (carry a link, publicly visible, an
    // original post rather than a boost). `*_link` drives the per-link
    // aggregation (look up a link's shares by id); `*_published` / `*_updated`
    // let the periodic active-link sweep range by recency instead of scanning
    // every sharing post. Created in production via CREATE INDEX CONCURRENTLY
    // ahead of the migration, whose CREATE INDEX IF NOT EXISTS is then a no-op.
    index("idx_post_news_share_link").on(table.linkId, table.published)
      .where(sql`
        ${table.linkId} IS NOT NULL AND ${table.sharedPostId} IS NULL
          AND ${table.visibility} IN ('public', 'unlisted')
      `),
    index("idx_post_article_link_published").on(table.linkId, table.published)
      .where(sql`
        ${table.type} = 'Article' AND ${table.linkId} IS NOT NULL
          AND ${table.sharedPostId} IS NULL
          AND ${table.replyTargetId} IS NULL
          AND ${table.quotedPostId} IS NULL
      `),
    index("idx_post_news_share_published").on(table.published).where(sql`
        ${table.linkId} IS NOT NULL AND ${table.sharedPostId} IS NULL
          AND ${table.visibility} IN ('public', 'unlisted')
      `),
    index("idx_post_news_share_updated").on(table.updated).where(sql`
        ${table.linkId} IS NOT NULL AND ${table.sharedPostId} IS NULL
          AND ${table.visibility} IN ('public', 'unlisted')
      `),
    index("idx_post_news_boost_updated").on(table.updated).where(sql`
        ${table.sharedPostId} IS NOT NULL
          AND ${table.visibility} IN ('public', 'unlisted')
      `),
  ],
);

export type Post = typeof postTable.$inferSelect;
export type NewPost = typeof postTable.$inferInsert;

// A candidate index for recent hashtag pages. Database triggers keep these
// rows in sync with post.tags, post.published and post.language, including
// old-code writes.
// Hashes and language prefixes bound index entry size; queries still recheck
// the exact JSONB key and full source language.
export const postHashtagTable = pgTable(
  "post_hashtag",
  {
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => postTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    tagHash: uuid("tag_hash").notNull(),
    published: timestamp({ withTimezone: true }).notNull(),
    language: varchar(),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.tagHash] }),
    index("idx_post_hashtag_tag_published").on(
      table.tagHash,
      desc(table.published),
      table.postId,
      sql`left(${table.language}, 64)`,
    ),
  ],
);

/**
 * How a translated post content variant was produced, as far as it is known.
 *
 * For local articles it mirrors `article_content.provenance`. For remote posts
 * it is derived at ingest from the actor types of the FEP-22cd `translator`
 * set: only people or groups mean `human`, only applications or services mean
 * `machine`, both mean `machine_reviewed`, and any actor that could not be
 * resolved (or an empty set) means `unknown`.
 */
export const postTranslationKindEnum = pgEnum("post_translation_kind", [
  "human",
  "machine",
  "machine_reviewed",
  "unknown",
]);

export type PostTranslationKind =
  (typeof postTranslationKindEnum.enumValues)[number];

/**
 * Whether a translated post content variant reflects its source.
 *
 * `unknown` means no freshness claim was made (or none could be established);
 * it never implies that the translation is current.
 */
export const postTranslationFreshnessEnum = pgEnum(
  "post_translation_freshness",
  ["current", "source_changed", "unknown"],
);

export type PostTranslationFreshness =
  (typeof postTranslationFreshnessEnum.enumValues)[number];

/**
 * One language version of a post's content.
 *
 * Remote posts get one row per language in the ActivityStreams
 * `content`/`contentMap` set (issue #330), replaced wholesale by every accepted
 * `Create`/`Update`; posts without language-tagged content store no rows and
 * are served from the `post` row itself. Local articles materialize their
 * published, completed `article_content` rows here, so every post type is
 * read through one shape; `article_content` remains the authoring table.
 *
 * The translation columns hold FEP-22cd metadata. For remote posts they are
 * claims asserted by the publishing server, never locally verified, and they
 * grant the named translators nothing.
 */
export const postContentVariantTable = pgTable(
  "post_content_variant",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => postTable.id, { onDelete: "cascade" }),
    // BCP 47 tag; `null` for an untagged default value from a remote object.
    language: varchar(),
    default: boolean().notNull().default(false),
    // The language this variant was translated from, when known locally.
    originalLanguage: varchar("original_language"),
    // Permalink of this language version, when the publisher has one.
    url: text(),
    name: text(),
    summary: text(),
    contentHtml: text("content_html").notNull(),
    // `null` when this variant is not a translation.
    translationKind: postTranslationKindEnum("translation_kind"),
    translatorIris: text("translator_iris")
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    // `null` exactly when `translationKind` is `null`.
    freshness: postTranslationFreshnessEnum(),
    // The FEP-22cd `sourceUpdated` value as published.
    sourceUpdated: timestamp("source_updated", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("post_content_variant_post_language_idx").on(
      table.postId,
      sql`coalesce(${table.language}, '')`,
    ),
    uniqueIndex("post_content_variant_post_default_idx")
      .on(table.postId)
      .where(sql`${table.default}`),
    check(
      "post_content_variant_translation_check",
      sql`(${table.translationKind} IS NULL) = (${table.freshness} IS NULL)`,
    ),
  ],
);

export type PostContentVariant = typeof postContentVariantTable.$inferSelect;
export type NewPostContentVariant = typeof postContentVariantTable.$inferInsert;

export const organizationPostAuthorTable = pgTable(
  "organization_post_author",
  {
    postId: uuid("post_id")
      .$type<Uuid>()
      .primaryKey()
      .references(() => postTable.id, { onDelete: "cascade" }),
    organizationAccountId: uuid("organization_account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    // The personal member to display as a co-author. When `attributionMode` is
    // `acting_account_only` this stores the credited member as well, so it is
    // non-null for a live attribution. It is nullable so deleting the member's
    // account keeps the row (and the separate publisher record) instead of
    // cascading it away.
    memberAccountId: uuid("member_account_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    // The personal account that actually executed the publication. It may
    // differ from `memberAccountId` when one member publishes another member's
    // shared draft. `null` means the publisher's account was deleted.
    publisherId: uuid("publisher_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    attributionMode: postAttributionModeEnum("attribution_mode")
      .notNull()
      .default("acting_account_only"),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("organization_post_author_organization_idx").on(
      table.organizationAccountId,
    ),
    index("organization_post_author_member_idx").on(table.memberAccountId),
    index("organization_post_author_publisher_idx").on(table.publisherId),
    check(
      "organization_post_author_self_check",
      sql`${table.organizationAccountId} <> ${table.memberAccountId}`,
    ),
  ],
);

export type OrganizationPostAuthor =
  typeof organizationPostAuthorTable.$inferSelect;
export type NewOrganizationPostAuthor =
  typeof organizationPostAuthorTable.$inferInsert;

export const quoteAuthorizationTable = pgTable(
  "quote_authorization",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    iri: text().notNull().unique(),
    quotePostIri: text("quote_post_iri").notNull(),
    quotePostId: uuid("quote_post_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => postTable.id, { onDelete: "set null" }),
    quotedPostId: uuid("quoted_post_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => postTable.id, { onDelete: "cascade" }),
    attributedActorId: uuid("attributed_actor_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    revoked: boolean().notNull().default(false),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index().on(table.quotePostIri),
    index().on(table.quotePostId),
    index().on(table.quotedPostId),
  ],
);

export type QuoteAuthorization = typeof quoteAuthorizationTable.$inferSelect;
export type NewQuoteAuthorization = typeof quoteAuthorizationTable.$inferInsert;

export const quoteRequestTable = pgTable(
  "quote_request",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    iri: text().notNull().unique(),
    quotePostId: uuid("quote_post_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => postTable.id, { onDelete: "cascade" }),
    quotedPostId: uuid("quoted_post_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => postTable.id, { onDelete: "cascade" }),
    accepted: timestamp({ withTimezone: true }),
    rejected: timestamp({ withTimezone: true }),
    objectUpdated: boolean("object_updated").notNull().default(true),
    superseded: timestamp({ withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index().on(table.quotePostId),
    index().on(table.quotedPostId),
    check(
      "quote_request_terminal_state_check",
      sql`NOT (${table.accepted} IS NOT NULL AND ${table.rejected} IS NOT NULL)`,
    ),
  ],
);

export type QuoteRequest = typeof quoteRequestTable.$inferSelect;
export type NewQuoteRequest = typeof quoteRequestTable.$inferInsert;

export const pinTable = pgTable(
  "pin",
  {
    postId: uuid("post_id").$type<Uuid>().notNull(),
    actorId: uuid("actor_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.actorId] }),
    foreignKey({
      columns: [table.postId, table.actorId],
      foreignColumns: [postTable.id, postTable.actorId],
    }).onDelete("cascade"),
    index().on(table.actorId),
  ],
);

export type Pin = typeof pinTable.$inferSelect;
export type NewPin = typeof pinTable.$inferInsert;

export const bookmarkTable = pgTable(
  "bookmark",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => postTable.id, { onDelete: "cascade" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.postId] }),
    index("idx_bookmark_account_created").on(
      table.accountId,
      desc(table.created),
      desc(table.postId),
    ),
    index().on(table.postId),
  ],
);

export type Bookmark = typeof bookmarkTable.$inferSelect;
export type NewBookmark = typeof bookmarkTable.$inferInsert;

export const mentionTable = pgTable(
  "mention",
  {
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => postTable.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.actorId] }),
    index().on(table.actorId),
  ],
);

export type Mention = typeof mentionTable.$inferSelect;
export type NewMention = typeof mentionTable.$inferInsert;

export const postMediumTypeEnum = pgEnum("post_medium_type", [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

export type PostMediumType = (typeof postMediumTypeEnum.enumValues)[number];

export function isPostMediumType(value: unknown): value is PostMediumType {
  return postMediumTypeEnum.enumValues.includes(value as PostMediumType);
}

export const postMediumTable = pgTable(
  "post_medium",
  {
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => postTable.id, { onDelete: "cascade" }),
    index: smallint().notNull(),
    type: postMediumTypeEnum().notNull(),
    url: text().notNull(),
    alt: text(),
    width: integer(),
    height: integer(),
    thumbnailKey: text("thumbnail_key").unique(),
    sensitive: boolean().notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.index] }),
    check("post_medium_index_check", sql`${table.index} >= 0`),
    check("post_medium_url_check", sql`${table.url} ~ '^https?://'`),
    check(
      "post_medium_width_height_check",
      sql`
        CASE
          WHEN ${table.width} IS NULL THEN ${table.height} IS NULL
          ELSE ${table.height} IS NOT NULL AND
               ${table.width} > 0 AND ${table.height} > 0
        END
      `,
    ),
  ],
);

export type PostMedium = typeof postMediumTable.$inferSelect;
export type NewPostMedium = typeof postMediumTable.$inferInsert;

export const postLinkTable = pgTable(
  "post_link",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    url: text().notNull().unique(),
    title: text(),
    siteName: text("site_name"),
    type: text(),
    description: text(),
    author: text(),
    imageUrl: text("image_url"),
    imageAlt: text("image_alt"),
    imageType: text("image_type"),
    imageWidth: integer("image_width"),
    imageHeight: integer("image_height"),
    creatorId: uuid("creator_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => actorTable.id, { onDelete: "set null" }),
    score: doublePrecision().notNull().default(0),
    weightedMass: doublePrecision("weighted_mass").notNull().default(0),
    recencyComponent: doublePrecision("recency_component").notNull().default(0),
    postCount: integer("post_count").notNull().default(0),
    firstShared: timestamp("first_shared", { withTimezone: true }),
    latestActivity: timestamp("latest_activity", { withTimezone: true }),
    scoreUpdated: timestamp("score_updated", { withTimezone: true }),
    // Moderator-applied penalty subtracted from `score` to demote a link in the
    // feed.  Persisted across recomputes (the recompute reads and re-applies it).
    scorePenalty: doublePrecision("score_penalty").notNull().default(0),
    // Flat promotion bonus added to `score` because a moderator-curated
    // `news_preferred_sharer` shared this link (the largest such sharer's bonus).
    // Recomputed, not edited directly; suppressed to 0 while `scorePenalty > 0`
    // (an explicit demotion/bury overrides the promotion), so the popular score
    // always reconstructs as `log10(max(1, weightedMass)) + recencyComponent +
    // promotionBonus - scorePenalty`.
    promotionBonus: doublePrecision("promotion_bonus").notNull().default(0),
    // Set when the link's URL matches a `news_excluded_pattern`; excludes it
    // from the feed list (every sort order) while leaving its discussion page
    // reachable.  Recomputed from the patterns, not edited directly.
    excludedFromNews: boolean("excluded_from_news").notNull().default(false),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    scraped: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check("post_link_url_check", sql`${table.url} ~ '^https?://'`),
    check("post_link_image_url_check", sql`${table.imageUrl} ~ '^https?://'`),
    check(
      "post_link_image_alt_check",
      sql`${table.imageAlt} IS NULL OR ${table.imageUrl} IS NOT NULL`,
    ),
    check(
      "post_link_image_type_check",
      sql`
        CASE
          WHEN ${table.imageType} IS NULL THEN true
          ELSE ${table.imageType} ~ '^image/' AND
               ${table.imageUrl} IS NOT NULL
        END
      `,
    ),
    check(
      "post_link_image_width_height_check",
      sql`
        CASE
          WHEN ${table.imageWidth} IS NOT NULL
          THEN ${table.imageUrl} IS NOT NULL AND
                 ${table.imageHeight} IS NOT NULL AND
                 ${table.imageWidth} > 0 AND
                 ${table.imageHeight} > 0
          WHEN ${table.imageHeight} IS NOT NULL
          THEN ${table.imageUrl} IS NOT NULL AND
               ${table.imageWidth} IS NOT NULL AND
               ${table.imageWidth} > 0 AND
               ${table.imageHeight} > 0
          ELSE true
        END
      `,
    ),
    index().on(table.creatorId),
    // News feed sorts.  The partial predicate `latest_activity IS NOT NULL`
    // is the canonical "has at least one public, non-boost sharing post" flag,
    // so scraped-but-never-publicly-shared links stay out of every feed query.
    // Every index carries the `id DESC` tiebreaker so it fully covers the
    // `(sortKey, id)` keyset pagination order (scores tie at 0 before/between
    // batch runs, and `first_shared` timestamps can collide).
    index("idx_post_link_score")
      .on(desc(table.score), desc(table.id))
      .where(isNotNull(table.latestActivity)),
    index("idx_post_link_first_shared")
      .on(desc(table.firstShared), desc(table.id))
      .where(isNotNull(table.latestActivity)),
    index("idx_post_link_weighted_mass")
      .on(desc(table.weightedMass), desc(table.id))
      .where(isNotNull(table.latestActivity)),
  ],
);

export type PostLink = typeof postLinkTable.$inferSelect;
export type NewPostLink = typeof postLinkTable.$inferInsert;

// Moderator-managed URL patterns; a link whose URL matches any of these is
// excluded from the News feed list.  Patterns are Web-standard `URLPattern`
// strings (e.g. `https://example.com/*`, `https://*.example.com/*`).
export const newsExcludedPatternTable = pgTable(
  "news_excluded_pattern",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    pattern: text().notNull().unique(),
    note: text(),
    creatorId: uuid("creator_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "set null" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [index().on(table.creatorId)],
);

export type NewsExcludedPattern = typeof newsExcludedPatternTable.$inferSelect;
export type NewNewsExcludedPattern =
  typeof newsExcludedPatternTable.$inferInsert;

// Moderator-curated actors whose shares are favored in the News feed.  A
// preferred sharer does two things, applied when scores are recomputed:
//
//  1.  Whitelist: its shares qualify as news shares even when it is a bot
//      (`Service`/`Application`) actor, which are otherwise excluded.  This is
//      what lets a curated automated feed (e.g. a Hacker News reposter) surface
//      at all.
//  2.  Promotion: the link it shares gets a flat `bonus` added to its popular
//      score (the largest bonus wins when several preferred sharers share the
//      same link), unless a moderator penalty on the link overrides it.
export const newsPreferredSharerTable = pgTable(
  "news_preferred_sharer",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    actorId: uuid("actor_id")
      .$type<Uuid>()
      .notNull()
      .unique()
      .references((): AnyPgColumn => actorTable.id, { onDelete: "cascade" }),
    // Flat amount added to the shared link's popular `score`.  In the score's
    // units one point is `NEWS_TAU_SECONDS` (~14h) of recency, so the presets in
    // `news.ts` are deliberately coarse; not a free-form dial.
    bonus: doublePrecision().notNull(),
    note: text(),
    creatorId: uuid("creator_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "set null" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [index().on(table.creatorId)],
);

export type NewsPreferredSharer = typeof newsPreferredSharerTable.$inferSelect;
export type NewNewsPreferredSharer =
  typeof newsPreferredSharerTable.$inferInsert;

// A durable backlog of actors whose News links need rescoring, drained by the
// background worker.  Curating or un-curating a `news_preferred_sharer` can
// affect every link the actor has ever shared; recomputing them inline would
// blow past the request's statement timeout for a high-volume feed bot, so the
// add/remove mutations only enqueue here (one row per actor: the PK is the
// de-dup) and the worker drains it in chunks off the request path.  This is a
// thin interim queue; it can be replaced by Fedify's general task queue once
// that lands (fedify-dev/fedify#206).
export const newsRescoreQueueTable = pgTable("news_rescore_queue", {
  actorId: uuid("actor_id")
    .$type<Uuid>()
    .primaryKey()
    .references((): AnyPgColumn => actorTable.id, { onDelete: "cascade" }),
  enqueued: timestamp({ withTimezone: true })
    .notNull()
    .default(currentTimestamp),
  // Lease timestamp: set when a worker claims this actor, refreshed while it
  // processes, and cleared (the row deleted) on success.  `null` means
  // unclaimed; a claim older than the lease window is treated as abandoned (the
  // worker crashed) and may be reclaimed.  This is what serializes processing of
  // a given actor across the per-process scheduled drains.
  claimed: timestamp({ withTimezone: true }),
  // Set by an enqueue that lands while a worker is already processing this actor
  // (the actor was re-added/removed mid-rescore).  The claim clears it; if it is
  // set again by the time processing finishes, the worker reopens the row for
  // another pass instead of deleting it, so links rescored before the change are
  // not left with stale state.
  dirty: boolean("dirty").notNull().default(false),
});

export type NewsRescoreQueueItem = typeof newsRescoreQueueTable.$inferSelect;
export type NewNewsRescoreQueueItem = typeof newsRescoreQueueTable.$inferInsert;

export const outboxEventSequence = pgSequence("outbox_event_sequence");

export const outboxEventStatusEnum = pgEnum("outbox_event_status", [
  "pending",
  "processing",
  "completed",
  "dead",
]);

export type OutboxEventStatus =
  (typeof outboxEventStatusEnum.enumValues)[number];

export interface OutboxEventError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

// Durable application events which must commit atomically with the state that
// produced them.  Payloads are versioned at the application boundary instead
// of inheriting the lifecycle of a queue library's private table format.
export const outboxEventTable = pgTable(
  "outbox_event",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    eventType: text("event_type").notNull(),
    payloadVersion: smallint("payload_version").notNull(),
    messageId: text("message_id").notNull(),
    groupId: uuid("group_id").$type<Uuid>().notNull(),
    sequence: bigint({ mode: "bigint" }).notNull(),
    position: integer().notNull(),
    orderingKey: text("ordering_key"),
    status: outboxEventStatusEnum().notNull().default("pending"),
    payload: jsonb().$type<unknown | null>(),
    activityId: text("activity_id"),
    activityType: text("activity_type"),
    inbox: text(),
    available: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    processingAttempts: integer("processing_attempts").notNull().default(0),
    leaseToken: uuid("lease_token").$type<Uuid>(),
    leased: timestamp({ withTimezone: true }),
    lastError: jsonb("last_error").$type<OutboxEventError | null>(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    completed: timestamp({ withTimezone: true }),
    failed: timestamp({ withTimezone: true }),
  },
  (table) => [
    uniqueIndex("outbox_event_message_idx").on(
      table.eventType,
      table.messageId,
    ),
    index("outbox_event_ready_idx").on(
      table.eventType,
      table.status,
      table.available,
      table.sequence,
      table.position,
    ),
    index("outbox_event_ordering_idx").on(
      table.orderingKey,
      table.status,
      table.sequence,
      table.position,
    ),
    index("outbox_event_lease_idx").on(table.status, table.leased),
  ],
);

export type OutboxEvent = typeof outboxEventTable.$inferSelect;
export type NewOutboxEvent = typeof outboxEventTable.$inferInsert;

// A small, DB-idempotent task for exercising producer/worker delivery.
export const applicationTaskReceiptTable = pgTable("application_task_receipt", {
  jobId: uuid("job_id").$type<Uuid>().primaryKey(),
  completed: timestamp({ withTimezone: true })
    .notNull()
    .default(currentTimestamp),
});

// Dispatch watermark, not execution completion. Updated atomically with intent.
export const scheduledWorkerDispatchTable = pgTable(
  "scheduled_worker_dispatch",
  {
    jobName: text("job_name").primaryKey(),
    scheduled: timestamp({ withTimezone: true }).notNull(),
  },
);

export const pollTable = pgTable(
  "poll",
  {
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .primaryKey()
      .references(() => postTable.id, { onDelete: "cascade" }),
    multiple: boolean().notNull(),
    votersCount: integer("voters_count").notNull().default(0),
    ends: timestamp({ withTimezone: true }).notNull(),
    endedNotificationsSent: timestamp("ended_notifications_sent", {
      withTimezone: true,
    }),
  },
  (table) => [
    check("poll_voters_count_check", sql`${table.votersCount} >= 0`),
    index("poll_ended_notifications_idx").on(
      table.endedNotificationsSent,
      table.ends,
    ),
  ],
);

export type Poll = typeof pollTable.$inferSelect;
export type NewPoll = typeof pollTable.$inferInsert;

export const pollOptionTable = pgTable(
  "poll_option",
  {
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => pollTable.postId, { onDelete: "cascade" }),
    index: smallint().notNull(),
    title: text().notNull(),
    votesCount: integer("votes_count").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.index] }),
    unique().on(table.postId, table.title),
    check("poll_option_index_check", sql`${table.index} >= 0`),
    check("poll_option_votes_count_check", sql`${table.votesCount} >= 0`),
  ],
);

export type PollOption = typeof pollOptionTable.$inferSelect;
export type NewPollOption = typeof pollOptionTable.$inferInsert;

export const pollVoteTable = pgTable(
  "poll_vote",
  {
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => pollTable.postId, { onDelete: "cascade" }),
    optionIndex: smallint("option_index").notNull(),
    actorId: uuid("actor_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => actorTable.id, { onDelete: "cascade" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.optionIndex, table.actorId] }),
    foreignKey({
      columns: [table.postId, table.optionIndex],
      foreignColumns: [pollOptionTable.postId, pollOptionTable.index],
    }),
  ],
);

export type PollVote = typeof pollVoteTable.$inferSelect;
export type NewPollVote = typeof pollVoteTable.$inferInsert;

export const reactionTable = pgTable(
  "reaction",
  {
    iri: text().notNull().primaryKey(),
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references(() => postTable.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    emoji: text(),
    customEmojiId: uuid("custom_emoji_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => customEmojiTable.id, {
        onDelete: "cascade",
      }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    uniqueIndex()
      .on(table.postId, table.actorId, table.emoji)
      .where(isNull(table.customEmojiId)),
    uniqueIndex()
      .on(table.postId, table.actorId, table.customEmojiId)
      .where(isNull(table.emoji)),
    index().on(table.postId),
    // Lets the news-score sweep (models/news.ts) find reactions created since a
    // cutoff by an index range instead of scanning the whole table.
    index("idx_reaction_created").on(table.created),
    check(
      "reaction_emoji_check",
      sql`
        ${table.emoji} IS NOT NULL
          AND length(${table.emoji}) > 0
          AND ${table.emoji} !~ '^[[:space:]:]+|[[:space:]:]+$'
          AND ${table.customEmojiId} IS NULL
        OR
          ${table.emoji} IS NULL AND ${table.customEmojiId} IS NOT NULL
      `,
    ),
  ],
);

export type Reaction = typeof reactionTable.$inferSelect;
export type NewReaction = typeof reactionTable.$inferInsert;

export const customEmojiTable = pgTable(
  "custom_emoji",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    iri: text().notNull().unique(),
    name: text().notNull(),
    imageType: text("image_type"),
    imageUrl: text("image_url").notNull(),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check("custom_emoji_name_check", sql`${table.name} ~ '^:[^:[:space:]]+:$'`),
    check(
      "custom_emoji_image_type_check",
      sql`
        CASE
          WHEN ${table.imageType} IS NULL THEN true
          ELSE ${table.imageType} ~ '^image/'
        END
      `,
    ),
    check(
      "custom_emoji_image_url_check",
      sql`${table.imageUrl} ~ '^https?://'`,
    ),
  ],
);

export type CustomEmoji = typeof customEmojiTable.$inferSelect;
export type NewCustomEmoji = typeof customEmojiTable.$inferInsert;

export const timelineItemTable = pgTable(
  "timeline_item",
  {
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "cascade" }),
    postId: uuid("post_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => postTable.id, { onDelete: "cascade" }),
    originalAuthorId: uuid("original_author_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => actorTable.id, { onDelete: "cascade" }),
    lastSharerId: uuid("last_sharer_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => actorTable.id, { onDelete: "set null" }),
    sharersCount: integer("sharers_count").notNull().default(0),
    // Denormalized copy of the underlying post's `type`. For shares this is
    // the type of the SHARED post (the original content) — `post_id` always
    // points to the underlying post, not the share wrapper, so the type
    // matches the row a JOIN would resolve. Carried on `timeline_item` so
    // `personalTimeline(postType: …)` queries (e.g. /feed/articles) can use
    // a covering index instead of joining `post` and filtering after the
    // fact, which scales linearly in feed depth.
    postType: postTypeEnum("post_type").notNull(),
    added: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    appended: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.postId] }),
    index("idx_timeline_item_account_id_added").on(
      table.accountId,
      sql`(${table.added}::timestamptz(3)) desc`,
      desc(table.postId),
    ),
    index("idx_timeline_item_account_id_appended").on(
      table.accountId,
      sql`(${table.appended}::timestamptz(3)) desc`,
      desc(table.postId),
    ),
    // Composite indexes for postType-filtered queries (e.g. /feed/articles,
    // /feed/without-shares with a postType filter). Cover the
    // (account_id, post_type) WHERE plus the (cursor)::timestamptz(3) DESC,
    // post_id DESC ORDER BY directly, so the planner can satisfy filtered
    // timeline reads without a post-join seq filter. Mirror the cast used
    // in the unfiltered _added/_appended indexes and in getPersonalTimeline's
    // ORDER BY (which keys on `appended` for the default and on `added` when
    // `withoutShares` is set).
    index("idx_timeline_item_account_id_post_type_appended").on(
      table.accountId,
      table.postType,
      sql`(${table.appended}::timestamptz(3)) desc`,
      desc(table.postId),
    ),
    index("idx_timeline_item_account_id_post_type_added").on(
      table.accountId,
      table.postType,
      sql`(${table.added}::timestamptz(3)) desc`,
      desc(table.postId),
    ),
    index("timeline_item_post_id_index").on(table.postId),
  ],
);

export type TimelineItem = typeof timelineItemTable.$inferSelect;
export type NewTimelineItem = typeof timelineItemTable.$inferInsert;

export const pushNotificationTargetTable = pgTable(
  "push_notification_target",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    service: pushNotificationServiceEnum().notNull(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "cascade" }),
    token: text(),
    endpoint: text(),
    p256dh: text(),
    auth: text(),
    expirationTime: timestamp("expiration_time", { withTimezone: true }),
    /**
     * Login session that registered an APNs target.  The target is removed
     * when that session ends.  Always `null` for FCM and Web Push targets.
     */
    sessionId: uuid("session_id").$type<Uuid>(),
    /**
     * When the login session in {@link sessionId} expires at the latest
     * (its creation time plus the session lifetime).  Sessions expire
     * silently in the key-value store, so APNs delivery skips a target once
     * this has passed without reading the session.  Set whenever
     * `session_id` is set and `null` otherwise.
     */
    sessionExpires: timestamp("session_expires", { withTimezone: true }),
    /**
     * APNs environment of the device token.  `null` means production
     * (rows registered before the column existed).  Always `null` for FCM
     * and Web Push targets.
     */
    apnsEnvironment: apnsEnvironmentEnum("apns_environment"),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index().on(table.accountId),
    index().on(table.sessionId),
    uniqueIndex("push_notification_target_service_token_unique")
      .on(table.service, table.token)
      .where(isNotNull(table.token)),
    uniqueIndex("push_notification_target_endpoint_unique")
      .on(table.endpoint)
      .where(isNotNull(table.endpoint)),
    check(
      "push_notification_target_shape_check",
      sql`
        CASE ${table.service}
          WHEN 'apns' THEN
            ${table.token} IS NOT NULL AND
            ${table.token} ~ '^[0-9a-f]{64}$' AND
            ${table.endpoint} IS NULL AND
            ${table.p256dh} IS NULL AND
            ${table.auth} IS NULL AND
            ${table.expirationTime} IS NULL
          WHEN 'fcm' THEN
            ${table.token} IS NOT NULL AND
            length(${table.token}) > 0 AND
            ${table.endpoint} IS NULL AND
            ${table.p256dh} IS NULL AND
            ${table.auth} IS NULL AND
            ${table.expirationTime} IS NULL
          WHEN 'web_push' THEN
            ${table.token} IS NULL AND
            ${table.endpoint} IS NOT NULL AND
            length(${table.endpoint}) > 0 AND
            ${table.p256dh} IS NOT NULL AND
            length(${table.p256dh}) > 0 AND
            ${table.auth} IS NOT NULL AND
            length(${table.auth}) > 0
        END
      `,
    ),
  ],
);

export type PushNotificationTarget =
  typeof pushNotificationTargetTable.$inferSelect;
export type NewPushNotificationTarget =
  typeof pushNotificationTargetTable.$inferInsert;

export const notificationTypeEnum = pgEnum("notification_type", [
  "follow",
  "mention",
  "reply",
  "share",
  "quote",
  "shared_post_updated",
  "quoted_post_updated",
  "react",
  "poll_ended",
  "organization_invitation",
  "organization_conversion_request",
  "article_translation_source_changed",
  "invitation_granted",
]);

export type NotificationType = (typeof notificationTypeEnum.enumValues)[number];

export const notificationTable = pgTable(
  "notification",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "cascade" }),
    type: notificationTypeEnum().notNull(),
    // For the postId column:
    // - When type is 'follow', this is not used
    // - When type is 'mention', this is the ID of the post containing the mention
    // - When type is 'reply', this is the ID of the reply post
    // - When type is 'share', this is the ID of the shared post
    // - When type is 'quote', this is the ID of the post doing the quoting
    // - When type is 'shared_post_updated', this is the updated shared post
    // - When type is 'quoted_post_updated', this is the updated quoted post
    // - When type is 'react', this is the ID of the post being reacted to
    // - When type is 'poll_ended', this is the ended Question post
    // - When type is 'organization_invitation', this is not used
    // - When type is 'organization_conversion_request', this is not used
    // - When type is 'article_translation_source_changed', this is the
    //   Article post whose original changed
    postId: uuid("post_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => postTable.id, { onDelete: "cascade" }),
    actorIds: uuid("actor_ids")
      .array()
      .$type<Uuid>()
      .notNull()
      .default(sql`(ARRAY[]::uuid[])`),
    emoji: text(),
    customEmojiId: uuid("custom_emoji_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => customEmojiTable.id, {
        onDelete: "cascade",
      }),
    organizationConversionRequestId: uuid("organization_conversion_request_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => organizationConversionRequestTable.id, {
        onDelete: "cascade",
      }),
    // For 'article_translation_source_changed': the newest published source
    // revision this outstanding notification is about. Always read from the
    // database when the row is written, never supplied by the caller, so a
    // retry can never install an older target.
    articleSourceRevisionId: uuid("article_source_revision_id")
      .$type<Uuid>()
      .references((): AnyPgColumn => articleSourceRevisionTable.id, {
        onDelete: "cascade",
      }),
    // For 'article_translation_source_changed': the affected languages,
    // recomputed (sorted and deduplicated) on every write, so a language that
    // has been reviewed in the meantime drops out instead of accumulating.
    translationLanguages: text("translation_languages")
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    invitationDistributionId: uuid("invitation_distribution_id").references(
      (): AnyPgColumn => invitationDistributionTable.id,
      { onDelete: "cascade" },
    ),
    invitationAmount: integer("invitation_amount"),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("idx_notification_account_id_created").on(
      table.accountId,
      desc(table.created),
    ),
    index("notification_post_id_index")
      .on(table.postId)
      .where(isNotNull(table.postId)),
    index("notification_article_source_revision_id_index")
      .on(table.articleSourceRevisionId)
      .where(isNotNull(table.articleSourceRevisionId)),
    check(
      "notification_post_id_check",
      sql`
        CASE ${table.type}::text
          WHEN 'follow' THEN ${table.postId} IS NULL
          WHEN 'organization_invitation' THEN ${table.postId} IS NULL
          WHEN 'organization_conversion_request'
          THEN ${table.postId} IS NULL
          WHEN 'invitation_granted' THEN ${table.postId} IS NULL
          ELSE ${table.postId} IS NOT NULL
        END
      `,
    ),
    check(
      "notification_emoji_check",
      sql`
        CASE ${table.type}::text
          WHEN 'react'
          THEN ${table.emoji} IS NOT NULL AND ${table.customEmojiId} IS NULL
            OR ${table.emoji} IS NULL AND ${table.customEmojiId} IS NOT NULL
          ELSE ${table.emoji} IS NULL AND ${table.customEmojiId} IS NULL
        END
      `,
    ),
    check(
      "notification_organization_conversion_request_id_check",
      sql`
        CASE ${table.type}::text
          WHEN 'organization_conversion_request'
          THEN ${table.organizationConversionRequestId} IS NOT NULL
          ELSE ${table.organizationConversionRequestId} IS NULL
        END
      `,
    ),
    check(
      "notification_article_translation_source_changed_check",
      sql`
        CASE ${table.type}::text
          WHEN 'article_translation_source_changed'
          THEN ${table.articleSourceRevisionId} IS NOT NULL
            AND cardinality(${table.translationLanguages}) > 0
          ELSE ${table.articleSourceRevisionId} IS NULL
            AND cardinality(${table.translationLanguages}) = 0
        END
      `,
    ),
    check(
      "notification_invitation_granted_check",
      sql`
        CASE ${table.type}::text
          WHEN 'invitation_granted'
          THEN ${table.invitationDistributionId} IS NOT NULL
            AND ${table.invitationAmount} IS NOT NULL
            AND ${table.invitationAmount} > 0
          ELSE ${table.invitationDistributionId} IS NULL
            AND ${table.invitationAmount} IS NULL
        END
      `,
    ),
    uniqueIndex()
      .on(table.accountId, table.actorIds)
      .where(sql`${table.type} = 'follow'`),
    uniqueIndex()
      .on(table.accountId, table.type, table.postId)
      .where(sql`${table.type} NOT IN ('follow', 'react')`),
    uniqueIndex("notification_organization_conversion_request_idx").on(
      table.accountId,
      table.type,
      table.organizationConversionRequestId,
    ),
    uniqueIndex("notification_invitation_distribution_idx")
      .on(table.accountId, table.type, table.invitationDistributionId)
      .where(sql`${table.type} = 'invitation_granted'`),
    uniqueIndex()
      .on(table.accountId, table.postId, table.emoji)
      .where(sql`${table.type} = 'react' AND ${table.customEmojiId} IS NULL`),
    uniqueIndex()
      .on(table.accountId, table.postId, table.customEmojiId)
      .where(sql`${table.type} = 'react' AND ${table.emoji} IS NULL`),
  ],
);

export type Notification = typeof notificationTable.$inferSelect;
export type NewNotification = typeof notificationTable.$inferInsert;

export const organizationNotificationReadTable = pgTable(
  "organization_notification_read",
  {
    organizationAccountId: uuid("organization_account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    memberAccountId: uuid("member_account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    read: timestamp({ withTimezone: true }).notNull().default(currentTimestamp),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({
      columns: [table.organizationAccountId, table.memberAccountId],
    }),
    index("organization_notification_read_member_idx").on(
      table.memberAccountId,
    ),
    check(
      "organization_notification_read_self_check",
      sql`${table.organizationAccountId} <> ${table.memberAccountId}`,
    ),
  ],
);

export type OrganizationNotificationRead =
  typeof organizationNotificationReadTable.$inferSelect;
export type NewOrganizationNotificationRead =
  typeof organizationNotificationReadTable.$inferInsert;

export const invitationDistributionKindEnum = pgEnum(
  "invitation_distribution_kind",
  ["scheduled", "manual", "grant"],
);

export const invitationDistributionTable = pgTable(
  "invitation_distribution",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    kind: invitationDistributionKindEnum().notNull(),
    actorId: uuid("actor_id")
      .$type<Uuid | null>()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "set null" }),
    actorUsername: varchar("actor_username", { length: 50 }),
    targetId: uuid("target_id")
      .$type<Uuid | null>()
      .references((): AnyPgColumn => accountTable.id, { onDelete: "set null" }),
    targetUsername: varchar("target_username", { length: 50 }),
    amount: integer().notNull(),
    accountsAffected: integer("accounts_affected").notNull(),
    eligibleAccountsCount: integer("eligible_accounts_count"),
    topThirdCount: integer("top_third_count"),
    cutoffDate: timestamp("cutoff_date", { withTimezone: true }),
    periodEnd: timestamp("period_end", { withTimezone: true }),
    runKey: text("run_key").unique(),
    note: text(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("invitation_distribution_created_idx").on(table.created, table.id),
    index("invitation_distribution_target_idx").on(
      table.targetId,
      table.created,
    ),
    check("invitation_distribution_amount_check", sql`${table.amount} >= 0`),
    check(
      "invitation_distribution_accounts_affected_check",
      sql`${table.accountsAffected} >= 0`,
    ),
    check(
      "invitation_distribution_grant_check",
      sql`
        ${table.kind} <> 'grant' OR
        (${table.amount} > 0 AND ${table.accountsAffected} = 1)
      `,
    ),
    check(
      "invitation_distribution_bulk_check",
      sql`
        ${table.kind} = 'grant' OR
        (${table.periodEnd} IS NOT NULL AND ${table.amount} = ${table.accountsAffected})
      `,
    ),
    check(
      "invitation_distribution_target_check",
      sql`${table.kind} = 'grant' OR ${table.targetId} IS NULL`,
    ),
    check(
      "invitation_distribution_target_username_check",
      sql`${table.kind} <> 'grant' OR ${table.targetUsername} IS NOT NULL`,
    ),
  ],
);

export type InvitationDistributionKind =
  (typeof invitationDistributionKindEnum.enumValues)[number];
export type InvitationDistribution =
  typeof invitationDistributionTable.$inferSelect;
export type NewInvitationDistribution =
  typeof invitationDistributionTable.$inferInsert;

export const invitationLinkTable = pgTable("invitation_link", {
  id: uuid().$type<Uuid>().primaryKey(),
  inviterId: uuid("inviter_id")
    .$type<Uuid>()
    .notNull()
    .references((): AnyPgColumn => accountTable.id, { onDelete: "cascade" }),
  invitationsLeft: integer("invitations_left").notNull(),
  message: text("message"),
  created: timestamp({ withTimezone: true })
    .notNull()
    .default(currentTimestamp),
  expires: timestamp({ withTimezone: true }),
});

export type InvitationLink = typeof invitationLinkTable.$inferSelect;
export type NewInvitationLink = typeof invitationLinkTable.$inferInsert;

export const articleDraftMediumTable = pgTable(
  "article_draft_medium",
  {
    articleDraftId: uuid("article_draft_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleDraftTable.id, { onDelete: "cascade" }),
    key: text().notNull(),
    mediumId: uuid("medium_id")
      .$type<Uuid>()
      .notNull()
      .references(() => mediumTable.id, { onDelete: "restrict" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.articleDraftId, table.key] }),
    index("article_draft_medium_medium_id_idx").on(table.mediumId),
  ],
);

export type ArticleDraftMedium = typeof articleDraftMediumTable.$inferSelect;
export type NewArticleDraftMedium = typeof articleDraftMediumTable.$inferInsert;

export const articleTranslationDraftMediumTable = pgTable(
  "article_translation_draft_medium",
  {
    articleTranslationDraftId: uuid("article_translation_draft_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleTranslationDraftTable.id, {
        onDelete: "cascade",
      }),
    key: text().notNull(),
    mediumId: uuid("medium_id")
      .$type<Uuid>()
      .notNull()
      .references(() => mediumTable.id, { onDelete: "restrict" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.articleTranslationDraftId, table.key] }),
    index("article_translation_draft_medium_medium_id_idx").on(table.mediumId),
  ],
);

export type ArticleTranslationDraftMedium =
  typeof articleTranslationDraftMediumTable.$inferSelect;
export type NewArticleTranslationDraftMedium =
  typeof articleTranslationDraftMediumTable.$inferInsert;

export const articleSourceMediumTable = pgTable(
  "article_source_medium",
  {
    articleSourceId: uuid("article_source_id")
      .$type<Uuid>()
      .notNull()
      .references(() => articleSourceTable.id, { onDelete: "cascade" }),
    key: text().notNull(),
    mediumId: uuid("medium_id")
      .$type<Uuid>()
      .notNull()
      .references(() => mediumTable.id, { onDelete: "restrict" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    primaryKey({ columns: [table.articleSourceId, table.key] }),
    index("article_source_medium_medium_id_idx").on(table.mediumId),
  ],
);

export type ArticleSourceMedium = typeof articleSourceMediumTable.$inferSelect;
export type NewArticleSourceMedium =
  typeof articleSourceMediumTable.$inferInsert;

export const adminStateTable = pgTable("admin_state", {
  key: text().primaryKey(),
  value: text().notNull(),
  updated: timestamp({ withTimezone: true })
    .notNull()
    .default(currentTimestamp),
});

export type AdminState = typeof adminStateTable.$inferSelect;
export type NewAdminState = typeof adminStateTable.$inferInsert;

export const flagStatusEnum = pgEnum("flag_status", [
  "pending",
  "reviewing",
  "resolved",
  "dismissed",
]);

export type FlagStatus = (typeof flagStatusEnum.enumValues)[number];

export const flagCaseStatusEnum = pgEnum("flag_case_status", [
  "pending",
  "reviewing",
  "resolved",
  "dismissed",
]);

export type FlagCaseStatus = (typeof flagCaseStatusEnum.enumValues)[number];

export const flagActionTypeEnum = pgEnum("flag_action_type", [
  "dismiss",
  "warning",
  "censor",
  "suspend",
  "ban",
]);

export type FlagActionType = (typeof flagActionTypeEnum.enumValues)[number];

export const flagAppealStatusEnum = pgEnum("flag_appeal_status", [
  "pending",
  "reviewing",
  "resolved",
]);

export type FlagAppealStatus = (typeof flagAppealStatusEnum.enumValues)[number];

export const flagAppealResultEnum = pgEnum("flag_appeal_result", [
  "dismissed",
  "reduced",
  "withdrawn",
  "increased",
]);

export type FlagAppealResult = (typeof flagAppealResultEnum.enumValues)[number];

export const moderationNotificationTypeEnum = pgEnum(
  "moderation_notification_type",
  [
    "flag_received",
    "action_taken",
    "appeal_received",
    "appeal_resolved",
    "suspension_ending",
  ],
);

export type ModerationNotificationType =
  (typeof moderationNotificationTypeEnum.enumValues)[number];

export const flagCaseTable = pgTable(
  "flag_case",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    targetActorId: uuid("target_actor_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    targetPostId: uuid("target_post_id")
      .$type<Uuid>()
      .references(() => postTable.id, { onDelete: "set null" }),
    // Kept even after the post row is deleted so the case stays attached to
    // a stable target reference (the evidence itself lives in
    // content_snapshot).
    targetPostIri: text("target_post_iri"),
    status: flagCaseStatusEnum().notNull().default("pending"),
    assignedModeratorId: uuid("assigned_moderator_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    resolved: timestamp({ withTimezone: true }),
  },
  (table) => [
    index().on(table.targetActorId),
    index("flag_case_status_created_idx").on(table.status, desc(table.created)),
    // Duplicate reports join the existing open case: at most one open case
    // per post target (keyed on the IRI so post deletion doesn't split
    // cases) and one per actor target for profile reports.
    uniqueIndex("flag_case_open_post_target_idx").on(
      table.targetActorId,
      table.targetPostIri,
    ).where(sql`
        ${table.status} IN ('pending', 'reviewing')
        AND ${table.targetPostIri} IS NOT NULL
      `),
    uniqueIndex("flag_case_open_actor_target_idx").on(table.targetActorId)
      .where(sql`
        ${table.status} IN ('pending', 'reviewing')
        AND ${table.targetPostIri} IS NULL
      `),
    check(
      "flag_case_resolved_check",
      sql`
        (${table.status} IN ('resolved', 'dismissed')) =
        (${table.resolved} IS NOT NULL)
      `,
    ),
    check(
      "flag_case_target_post_iri_check",
      sql`${table.targetPostId} IS NULL OR ${table.targetPostIri} IS NOT NULL`,
    ),
  ],
);

export type FlagCase = typeof flagCaseTable.$inferSelect;
export type NewFlagCase = typeof flagCaseTable.$inferInsert;

export interface FlagLlmAnalysisMatch {
  provision: string;
  confidence: number;
  rationale: string;
}

export interface FlagLlmAnalysis {
  matches: FlagLlmAnalysisMatch[];
  summary: string;
  model: string;
  analyzed: string;
  error?: string;
}

export const flagTable = pgTable(
  "flag",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    // IRI of the incoming ActivityPub Flag activity; NULL for reports
    // submitted by local users.  Used to deduplicate redelivered activities.
    iri: text().unique(),
    // References actor rather than account so that external reports received
    // via ActivityPub can be attributed to the sending remote actor
    // (typically the remote instance actor).
    reporterId: uuid("reporter_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    targetActorId: uuid("target_actor_id")
      .$type<Uuid>()
      .notNull()
      .references(() => actorTable.id, { onDelete: "cascade" }),
    targetPostId: uuid("target_post_id")
      .$type<Uuid>()
      .references(() => postTable.id, { onDelete: "set null" }),
    targetPostIri: text("target_post_iri"),
    reason: text().notNull(),
    // Hash of the most recent Git commit that touched the
    // CODE_OF_CONDUCT.*.md files at report time, so the report can be
    // interpreted against the code of conduct text it was filed under.
    cocVersion: text("coc_version"),
    llmAnalysis: jsonb("llm_analysis").$type<FlagLlmAnalysis>(),
    status: flagStatusEnum().notNull().default("pending"),
    caseId: uuid("case_id")
      .$type<Uuid>()
      .notNull()
      .references(() => flagCaseTable.id, { onDelete: "cascade" }),
    // Whether the reporter explicitly opted in to forwarding this report to
    // the remote instance after moderator action.
    forwardToRemote: boolean("forward_to_remote").notNull().default(false),
    updated: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index().on(table.caseId),
    index("flag_reporter_id_created_idx").on(
      table.reporterId,
      desc(table.created),
    ),
    index().on(table.targetActorId),
    // One open report per reporter per case, so repeated reports of the same
    // target by the same user are rejected at the database level.
    uniqueIndex("flag_open_reporter_case_idx")
      .on(table.caseId, table.reporterId)
      .where(sql`${table.status} IN ('pending', 'reviewing')`),
    check(
      "flag_target_post_iri_check",
      sql`${table.targetPostId} IS NULL OR ${table.targetPostIri} IS NOT NULL`,
    ),
  ],
);

export type Flag = typeof flagTable.$inferSelect;
export type NewFlag = typeof flagTable.$inferInsert;

export interface ContentSnapshotMetadata {
  postType?: PostType;
  name?: string;
  summary?: string;
  language?: string;
  visibility?: PostVisibility;
  sensitive?: boolean;
  mediaUrls?: string[];
  actorHandle: string;
  actorName?: string;
  actorAvatarUrl?: string;
  published?: string;
}

export const contentSnapshotTable = pgTable(
  "content_snapshot",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    flagId: uuid("flag_id")
      .$type<Uuid>()
      .notNull()
      .unique()
      .references(() => flagTable.id, { onDelete: "cascade" }),
    postId: uuid("post_id")
      .$type<Uuid>()
      .references(() => postTable.id, { onDelete: "set null" }),
    postIri: text("post_iri"),
    // Rendered HTML at snapshot time: the post's contentHtml for content
    // reports, or the actor's bioHtml (possibly empty) for profile reports.
    // This is the canonical evidence, preserved even if the original is
    // edited or deleted.
    contentHtml: text("content_html").notNull(),
    // Original source markup at snapshot time; only available for local
    // posts (note sources and article contents), NULL for remote posts.
    sourceContent: text("source_content"),
    metadata: jsonb().$type<ContentSnapshotMetadata>(),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    check(
      "content_snapshot_post_iri_check",
      sql`${table.postId} IS NULL OR ${table.postIri} IS NOT NULL`,
    ),
  ],
);

export type ContentSnapshot = typeof contentSnapshotTable.$inferSelect;
export type NewContentSnapshot = typeof contentSnapshotTable.$inferInsert;

// Immutable audit records: if a decision changes (e.g. through an appeal),
// a new action record is created rather than updating an existing one.
export const flagActionTable = pgTable(
  "flag_action",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    caseId: uuid("case_id")
      .$type<Uuid>()
      .notNull()
      .references(() => flagCaseTable.id, { onDelete: "cascade" }),
    // Internal audit trail only; never exposed to the reported user.
    // Notifications are sent under the moderation team's collective
    // identity.  onDelete: "restrict" so the audit trail cannot be silently
    // destroyed by deleting a moderator account.
    moderatorId: uuid("moderator_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "restrict" }),
    actionType: flagActionTypeEnum("action_type").notNull(),
    violatedProvisions: text("violated_provisions")
      .array()
      .notNull()
      .default(sql`(ARRAY[]::text[])`),
    // Internal rationale; may contain details not appropriate to share with
    // the reported user (those go to messageToUser instead).
    rationale: text().notNull(),
    messageToUser: text("message_to_user"),
    suspensionStarts: timestamp("suspension_starts", { withTimezone: true }),
    suspensionEnds: timestamp("suspension_ends", { withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index().on(table.caseId),
    check(
      "flag_action_provisions_check",
      sql`
        ${table.actionType} = 'dismiss' OR
        cardinality(${table.violatedProvisions}) > 0
      `,
    ),
    check(
      "flag_action_suspension_check",
      sql`
        CASE ${table.actionType}
          WHEN 'suspend' THEN
            ${table.suspensionStarts} IS NOT NULL AND
            ${table.suspensionEnds} IS NOT NULL AND
            ${table.suspensionEnds} > ${table.suspensionStarts}
          ELSE
            ${table.suspensionStarts} IS NULL AND
            ${table.suspensionEnds} IS NULL
        END
      `,
    ),
  ],
);

export type FlagAction = typeof flagActionTable.$inferSelect;
export type NewFlagAction = typeof flagActionTable.$inferInsert;

export const flagAppealTable = pgTable(
  "flag_appeal",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    // Appeals target a specific action (a case may accumulate several
    // actions over time), and each action can be appealed at most once.
    actionId: uuid("action_id")
      .$type<Uuid>()
      .notNull()
      .unique()
      .references(() => flagActionTable.id, { onDelete: "cascade" }),
    // References account (not actor): appeals are filed in-app, so only
    // local users can appeal.  Sanctioned remote users contest through
    // their own instance's moderation process.
    appellantId: uuid("appellant_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    reason: text().notNull(),
    additionalContext: text("additional_context"),
    status: flagAppealStatusEnum().notNull().default("pending"),
    result: flagAppealResultEnum(),
    reviewerId: uuid("reviewer_id")
      .$type<Uuid>()
      .references(() => accountTable.id, { onDelete: "set null" }),
    reviewRationale: text("review_rationale"),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
    resolved: timestamp({ withTimezone: true }),
  },
  (table) => [
    index().on(table.appellantId),
    check(
      "flag_appeal_resolved_check",
      sql`
        CASE ${table.status}
          WHEN 'resolved' THEN
            ${table.result} IS NOT NULL AND ${table.resolved} IS NOT NULL
          ELSE
            ${table.result} IS NULL AND ${table.resolved} IS NULL
        END
      `,
    ),
  ],
);

export type FlagAppeal = typeof flagAppealTable.$inferSelect;
export type NewFlagAppeal = typeof flagAppealTable.$inferInsert;

// Moderation notifications are deliberately separate from the notification
// table: its notification_post_id_check constraint requires a post for
// every non-follow type (but e.g. an action on a user report has no post),
// and its actor_ids column surfaces the actors who triggered the
// notification, which must never happen for reporter identities.
export const moderationNotificationTable = pgTable(
  "moderation_notification",
  {
    id: uuid().$type<Uuid>().primaryKey(),
    accountId: uuid("account_id")
      .$type<Uuid>()
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    type: moderationNotificationTypeEnum().notNull(),
    caseId: uuid("case_id")
      .$type<Uuid>()
      .references(() => flagCaseTable.id, { onDelete: "cascade" }),
    actionId: uuid("action_id")
      .$type<Uuid>()
      .references(() => flagActionTable.id, { onDelete: "cascade" }),
    appealId: uuid("appeal_id")
      .$type<Uuid>()
      .references(() => flagAppealTable.id, { onDelete: "cascade" }),
    read: timestamp({ withTimezone: true }),
    created: timestamp({ withTimezone: true })
      .notNull()
      .default(currentTimestamp),
  },
  (table) => [
    index("moderation_notification_account_created_idx").on(
      table.accountId,
      desc(table.created),
    ),
    check(
      "moderation_notification_ref_check",
      sql`
        CASE ${table.type}
          WHEN 'flag_received' THEN
            ${table.caseId} IS NOT NULL AND
            ${table.actionId} IS NULL AND
            ${table.appealId} IS NULL
          WHEN 'action_taken' THEN
            ${table.actionId} IS NOT NULL AND
            ${table.caseId} IS NULL AND
            ${table.appealId} IS NULL
          WHEN 'suspension_ending' THEN
            ${table.actionId} IS NOT NULL AND
            ${table.caseId} IS NULL AND
            ${table.appealId} IS NULL
          ELSE
            ${table.appealId} IS NOT NULL AND
            ${table.caseId} IS NULL AND
            ${table.actionId} IS NULL
        END
      `,
    ),
    // suspension_ending notifications are created lazily; at most one per
    // action per account.
    uniqueIndex("moderation_notification_suspension_ending_idx")
      .on(table.accountId, table.actionId)
      .where(sql`${table.type} = 'suspension_ending'`),
    // At most one *unread* flag_received notification per moderator per
    // case, so concurrent reports on the same case cannot flood the
    // moderation queue (inserts race on this index and lose harmlessly).
    uniqueIndex("moderation_notification_flag_received_idx").on(
      table.accountId,
      table.caseId,
    ).where(sql`
        ${table.type} = 'flag_received' AND ${table.read} IS NULL
      `),
  ],
);

export type ModerationNotification =
  typeof moderationNotificationTable.$inferSelect;
export type NewModerationNotification =
  typeof moderationNotificationTable.$inferInsert;
