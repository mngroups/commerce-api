-- Approved prices (setup and monthly), and the customer export opens on every plan.
UPDATE "plans" SET "monthly_price" = 179000, "setup_price" = 1000000,
  "limits" = "limits" || '{"customer_export": true}'::jsonb
WHERE "code" = 'mulai';
--> statement-breakpoint
UPDATE "plans" SET "monthly_price" = 549000, "setup_price" = 3500000 WHERE "code" = 'tumbuh';
--> statement-breakpoint
UPDATE "plans" SET "monthly_price" = 1500000, "setup_price" = 5000000 WHERE "code" = 'multichannel';
