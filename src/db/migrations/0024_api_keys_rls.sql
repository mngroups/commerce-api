-- F9 (prepared): RLS on shop_api_keys, same policy shape as other shop-owned tables.
ALTER TABLE "shop_api_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shop_api_keys_shop" ON "shop_api_keys" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
