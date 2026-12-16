-- Custom themes: RLS on shop_themes, and shops may only read either table (the platform writes).
ALTER TABLE "shop_themes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shop_themes_shop" ON "shop_themes" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON "shop_themes", "theme_versions" FROM commerce_app;
