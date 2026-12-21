ALTER TABLE "products" ADD COLUMN "seo_title" varchar(70);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "seo_description" varchar(160);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "attribution" jsonb;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "marketing_secrets" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "server_events" jsonb DEFAULT '{}'::jsonb NOT NULL;