-- Storefront (project 3): RLS on storefront_configs, same policy shape as other shop-owned tables.
ALTER TABLE "storefront_configs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "storefront_configs_shop" ON "storefront_configs" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
