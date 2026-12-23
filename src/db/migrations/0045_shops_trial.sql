ALTER TABLE "shops" ADD COLUMN "trial_graduated_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "shops" SET "trial_graduated_at" = now();
