SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
LOCK TABLE "post" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "post")
    AND current_setting('hackerspub.reply_target_iri_cutover', true) IS DISTINCT FROM 'ready'
  THEN
    RAISE EXCEPTION 'Pause legacy post writers and follow the reply target IRI cutover in DEPLOYMENT.md before applying this migration.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "post" child
    LEFT JOIN "post" parent ON parent."id" = child."reply_target_id"
    WHERE
      (child."reply_target_id" IS NOT NULL
        AND (parent."id" IS NULL OR child."reply_target_iri" IS DISTINCT FROM parent."iri"))
      OR (child."shared_post_id" IS NOT NULL
        AND (child."reply_target_id" IS NOT NULL OR child."reply_target_iri" IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'Backfill linked reply target IRIs and fix invalid share relations before applying this migration.';
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "post"
  ADD CONSTRAINT "post_reply_target_iri_check"
    CHECK ("reply_target_id" IS NULL OR "reply_target_iri" IS NOT NULL),
  ADD CONSTRAINT "post_reply_target_pair_fk"
    FOREIGN KEY ("reply_target_id", "reply_target_iri") REFERENCES "post" ("id", "iri")
    MATCH SIMPLE ON DELETE SET NULL ("reply_target_id") ON UPDATE CASCADE,
  ADD CONSTRAINT "post_share_reply_target_check"
    CHECK ("shared_post_id" IS NULL OR ("reply_target_id" IS NULL AND "reply_target_iri" IS NULL));
--> statement-breakpoint
ALTER TABLE "post"
  DROP CONSTRAINT "post_reply_target_id_post_id_fk",
  DROP CONSTRAINT "post_shared_post_id_reply_target_id_check";
