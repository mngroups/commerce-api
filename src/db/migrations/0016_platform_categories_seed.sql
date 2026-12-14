-- Mall taxonomy (plan 4): the launch categories, as data. Edit rows, never this file.
-- seed:start
INSERT INTO "platform_categories" ("slug", "name", "position") VALUES
  ('fashion', 'Fashion', 1),
  ('makanan-minuman', 'Makanan & Minuman', 2)
ON CONFLICT ("slug") DO NOTHING;
--> statement-breakpoint
INSERT INTO "platform_categories" ("slug", "name", "parent_id", "position")
SELECT c.slug, c.name, p.id, c.position
FROM (VALUES
  ('pakaian-wanita', 'Pakaian Wanita', 'fashion', 1),
  ('pakaian-pria', 'Pakaian Pria', 'fashion', 2),
  ('muslim', 'Busana Muslim', 'fashion', 3),
  ('tas-aksesoris', 'Tas & Aksesoris', 'fashion', 4),
  ('makanan-ringan', 'Makanan Ringan', 'makanan-minuman', 1),
  ('kue-roti', 'Kue & Roti', 'makanan-minuman', 2),
  ('minuman', 'Minuman', 'makanan-minuman', 3),
  ('bumbu-bahan', 'Bumbu & Bahan Masak', 'makanan-minuman', 4)
) AS c(slug, name, parent, position)
JOIN "platform_categories" p ON p.slug = c.parent
ON CONFLICT ("slug") DO NOTHING;
-- seed:end
--> statement-breakpoint
-- No API ever set products.platform_category_id; clear anything that points nowhere
-- before the foreign key (next migration) is added.
UPDATE "products" SET "platform_category_id" = NULL
WHERE "platform_category_id" IS NOT NULL
  AND "platform_category_id" NOT IN (SELECT "id" FROM "platform_categories");
