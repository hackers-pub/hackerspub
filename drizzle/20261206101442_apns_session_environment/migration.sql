CREATE TYPE "apns_environment" AS ENUM('production', 'sandbox');--> statement-breakpoint
ALTER TABLE "push_notification_target" ADD COLUMN "session_id" uuid;--> statement-breakpoint
ALTER TABLE "push_notification_target" ADD COLUMN "apns_environment" "apns_environment";--> statement-breakpoint
CREATE INDEX "push_notification_target_session_id_index" ON "push_notification_target" ("session_id");