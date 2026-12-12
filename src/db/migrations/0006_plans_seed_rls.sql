-- Plans (F1): RLS on shop_subscriptions, the three seed plans, and a 1-month tumbuh trial
-- for every shop that has no current subscription. Plan values are data: change rows later.
ALTER TABLE "shop_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shop_subscriptions_shop" ON "shop_subscriptions" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
INSERT INTO "plans" ("code", "name", "monthly_price", "setup_price", "mall_fee_bps", "limits") VALUES
  ('mulai', 'Omza Mulai', 199000, 1500000, 300, '{"max_products": 100, "max_staff": 1, "custom_domain": false, "themes": 1, "marketplace_channels": 0}'),
  ('tumbuh', 'Omza Tumbuh', 549000, 5000000, 200, '{"max_products": 1000, "max_staff": 5, "custom_domain": true, "themes": null, "marketplace_channels": 0}'),
  ('multichannel', 'Omza Multi-channel', 2500000, 7000000, 100, '{"max_products": null, "max_staff": 15, "custom_domain": true, "themes": null, "marketplace_channels": null}')
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
-- backfill:start
INSERT INTO "shop_subscriptions" ("shop_id", "plan_code", "status", "current_period_start", "current_period_end", "mall_fee_bps_override", "created_by")
SELECT s.id, 'tumbuh', 'trial', now(),
  ((now() AT TIME ZONE s.timezone) + interval '1 month') AT TIME ZONE s.timezone,
  nullif(s.platform_fee_bps, 0), 'migration'
FROM "shops" s
WHERE NOT EXISTS (
  SELECT 1 FROM "shop_subscriptions" x
  WHERE x.shop_id = s.id AND x.status IN ('trial', 'active', 'past_due')
);
-- backfill:end
