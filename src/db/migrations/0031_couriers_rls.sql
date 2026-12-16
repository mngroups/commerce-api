-- Couriers: RLS on the shop's shipping account and saved quotes.
ALTER TABLE "shop_shipping_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shop_shipping_accounts_shop" ON "shop_shipping_accounts" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "shipping_quotes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shipping_quotes_shop" ON "shipping_quotes" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
