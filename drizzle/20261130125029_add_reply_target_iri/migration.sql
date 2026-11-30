ALTER TABLE "post" ADD COLUMN "reply_target_iri" text;--> statement-breakpoint
-- Production can prebuild this index with CREATE UNIQUE INDEX CONCURRENTLY.
CREATE UNIQUE INDEX IF NOT EXISTS "idx_post_id_iri" ON "post" ("id","iri");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('idx_post_id_iri')
      AND indrelid = 'post'::regclass
      AND indisunique AND indimmediate AND indisready AND indisvalid
      AND indnkeyatts = 2 AND indnatts = 2
      AND indpred IS NULL AND indexprs IS NULL
      AND pg_get_indexdef(indexrelid, 1, true) = 'id'
      AND pg_get_indexdef(indexrelid, 2, true) = 'iri'
  ) THEN
    RAISE EXCEPTION 'The idx_post_id_iri index has the wrong definition or is invalid. Inspect and rebuild it before retrying.';
  END IF;
END
$$;
