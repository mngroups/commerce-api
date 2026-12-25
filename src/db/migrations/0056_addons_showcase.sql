ALTER TABLE "addons" ADD COLUMN "tagline" varchar(80) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "addons" ADD COLUMN "highlights" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "addons" ADD COLUMN "icon" text DEFAULT 'sparkles' NOT NULL;--> statement-breakpoint
ALTER TABLE "addons" ADD COLUMN "color" text DEFAULT 'teal' NOT NULL;--> statement-breakpoint
ALTER TABLE "addons" ADD CONSTRAINT "addons_highlights_check" CHECK (cardinality("addons"."highlights") <= 5);--> statement-breakpoint
ALTER TABLE "addons" ADD CONSTRAINT "addons_icon_check" CHECK ("icon" in ('sparkles', 'megaphone', 'music', 'search', 'camera', 'palette', 'store', 'mail', 'message-circle', 'chart-line'));--> statement-breakpoint
ALTER TABLE "addons" ADD CONSTRAINT "addons_color_check" CHECK ("color" in ('teal', 'blue', 'rose', 'violet', 'amber', 'slate'));