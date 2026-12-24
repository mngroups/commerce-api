-- Add-ons: sellers read their own purchases inside withShop.
ALTER TABLE "addon_purchases" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "addon_purchases_shop" ON "addon_purchases" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
-- The first two add-ons, inactive: operators set the real price and copy, then activate them.
INSERT INTO "addons" ("code", "name", "summary", "description", "price", "form_fields", "active", "position") VALUES
('ads-setup-meta', 'Setup Iklan Meta', 'Tim kami menyiapkan akun iklan Meta dan meluncurkan kampanye pertama toko Anda.', 'Yang dikerjakan:
- Business Manager dan akun iklan, serta verifikasi domain toko
- Pixel dan Conversions API (CAPI) di Omza
- Katalog produk tersambung ke Meta lewat feed Omza
- Kampanye pertama dengan iklan dari materi Anda
- Template UTM, supaya hasilnya terlihat di laporan Iklan

Sekali setup, lalu selesai. Budget iklan dibayar langsung ke Meta.', 1, '{contact_whatsapp,daily_budget,product_ids,attachments,material_link,notes}', false, 1),
('ads-setup-tiktok', 'Setup Iklan TikTok', 'Tim kami menyiapkan TikTok Ads Manager dan meluncurkan kampanye pertama toko Anda.', 'Yang dikerjakan:
- Akun TikTok Ads Manager dan verifikasi domain toko
- TikTok Pixel dan Events API di Omza
- Katalog produk tersambung ke TikTok lewat feed Omza
- Kampanye pertama dengan iklan dari materi Anda
- Template UTM, supaya hasilnya terlihat di laporan Iklan

Sekali setup, lalu selesai. Budget iklan dibayar langsung ke TikTok.', 1, '{contact_whatsapp,daily_budget,product_ids,attachments,material_link,notes}', false, 2)
ON CONFLICT ("code") DO NOTHING;
