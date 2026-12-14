-- F8 (prepared): RLS on the shop-owned unit and price tables, same policy shape as other shop-owned tables.
ALTER TABLE "variant_units" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "variant_units_shop" ON "variant_units" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "price_lists" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "price_lists_shop" ON "price_lists" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "variant_prices" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "variant_prices_shop" ON "variant_prices" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
