CREATE TABLE "ai_crawl_daily" (
	"shop_id" uuid NOT NULL,
	"day" date NOT NULL,
	"operator" varchar(20) NOT NULL,
	"page_kind" varchar(10) NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_crawl_daily_shop_id_day_operator_page_kind_pk" PRIMARY KEY("shop_id","day","operator","page_kind"),
	CONSTRAINT "ai_crawl_daily_operator_check" CHECK (operator in ('openai', 'perplexity', 'anthropic', 'google', 'meta', 'amazon', 'bytedance', 'commoncrawl')),
	CONSTRAINT "ai_crawl_daily_page_kind_check" CHECK (page_kind in ('home', 'product', 'category', 'info', 'other'))
);
--> statement-breakpoint
ALTER TABLE "analytics_events" DROP CONSTRAINT "analytics_events_source_check";--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "faq" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "shop_info" jsonb;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "indexnow_pinged_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "ai_crawl_daily_day_idx" ON "ai_crawl_daily" USING btree ("day");--> statement-breakpoint
ALTER TABLE "analytics_events" ADD CONSTRAINT "analytics_events_source_check" CHECK (source in ('instagram', 'facebook', 'tiktok', 'google', 'whatsapp', 'ai', 'direct', 'other'));--> statement-breakpoint
-- RLS like every shop-owned table.
ALTER TABLE "ai_crawl_daily" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "ai_crawl_daily_shop" ON "ai_crawl_daily" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
-- AI visibility becomes a plan limit (missing key reads false): Tumbuh and up.
UPDATE "plans" SET "limits" = "limits" || jsonb_build_object('ai_visibility', "code" <> 'mulai');
