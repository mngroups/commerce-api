-- Showcase fields for the two seeded add-ons. Only rows whose description is still the seeded
-- text are touched, so an operator's edits are never overwritten.
UPDATE "addons" SET "tagline" = 'Facebook & Instagram', "icon" = 'megaphone', "color" = 'blue',
  "highlights" = ARRAY['Business Manager dan akun iklan, serta verifikasi domain toko', 'Pixel dan Conversions API (CAPI) di Omza', 'Katalog produk tersambung ke Meta lewat feed Omza', 'Kampanye pertama dengan iklan dari materi Anda', 'Template UTM, supaya hasilnya terlihat di laporan Iklan']::text[],
  "description" = 'Sekali setup, lalu selesai. Budget iklan dibayar langsung ke Meta, tidak termasuk harga ini.'
WHERE "code" = 'ads-setup-meta' AND "description" = 'Yang dikerjakan:
- Business Manager dan akun iklan, serta verifikasi domain toko
- Pixel dan Conversions API (CAPI) di Omza
- Katalog produk tersambung ke Meta lewat feed Omza
- Kampanye pertama dengan iklan dari materi Anda
- Template UTM, supaya hasilnya terlihat di laporan Iklan

Sekali setup, lalu selesai. Budget iklan dibayar langsung ke Meta.';
--> statement-breakpoint
UPDATE "addons" SET "tagline" = 'TikTok Ads Manager', "icon" = 'music', "color" = 'rose',
  "highlights" = ARRAY['Akun TikTok Ads Manager dan verifikasi domain toko', 'TikTok Pixel dan Events API di Omza', 'Katalog produk tersambung ke TikTok lewat feed Omza', 'Kampanye pertama dengan iklan dari materi Anda', 'Template UTM, supaya hasilnya terlihat di laporan Iklan']::text[],
  "description" = 'Sekali setup, lalu selesai. Budget iklan dibayar langsung ke TikTok, tidak termasuk harga ini.'
WHERE "code" = 'ads-setup-tiktok' AND "description" = 'Yang dikerjakan:
- Akun TikTok Ads Manager dan verifikasi domain toko
- TikTok Pixel dan Events API di Omza
- Katalog produk tersambung ke TikTok lewat feed Omza
- Kampanye pertama dengan iklan dari materi Anda
- Template UTM, supaya hasilnya terlihat di laporan Iklan

Sekali setup, lalu selesai. Budget iklan dibayar langsung ke TikTok.';
