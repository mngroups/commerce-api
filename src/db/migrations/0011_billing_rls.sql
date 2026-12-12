-- MN billing (F3): sellers read their own invoices and lines inside withShop.
ALTER TABLE "platform_invoices" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "platform_invoices_shop" ON "platform_invoices" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "platform_invoice_lines" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "platform_invoice_lines_shop" ON "platform_invoice_lines" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
