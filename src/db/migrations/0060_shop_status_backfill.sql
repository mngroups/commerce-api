-- RLS like every shop-owned table.
ALTER TABLE "shop_status_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shop_status_events_shop" ON "shop_status_events" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
-- Shops suspended before reasons existed were closed by the overdue rules. One statement, so
-- the columns and their event cannot disagree.
WITH backfilled AS (
  UPDATE "shops" SET "suspended_reason" = 'overdue', "suspended_at" = now()
  WHERE "status" = 'suspended'
  RETURNING "id", "suspended_at"
)
INSERT INTO "shop_status_events" ("shop_id", "status", "reason", "at")
SELECT "id", 'suspended', 'overdue', "suspended_at" FROM backfilled;
