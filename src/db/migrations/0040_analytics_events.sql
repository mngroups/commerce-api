CREATE TABLE "analytics_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"type" varchar(20) NOT NULL,
	"visitor_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"path" varchar(300) NOT NULL,
	"product_id" uuid,
	"referrer_host" varchar(200),
	"utm_source" varchar(100),
	"utm_medium" varchar(100),
	"utm_campaign" varchar(100),
	"source" varchar(20) NOT NULL,
	"device" varchar(10) NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_events_type_check" CHECK (type in ('page_view', 'view_item', 'add_to_cart', 'begin_checkout')),
	CONSTRAINT "analytics_events_source_check" CHECK (source in ('instagram', 'facebook', 'tiktok', 'google', 'whatsapp', 'direct', 'other')),
	CONSTRAINT "analytics_events_device_check" CHECK (device in ('mobile', 'tablet', 'desktop'))
);
--> statement-breakpoint
CREATE INDEX "analytics_events_shop_occurred_idx" ON "analytics_events" USING btree ("shop_id","occurred_at");--> statement-breakpoint
CREATE INDEX "analytics_events_occurred_idx" ON "analytics_events" USING btree ("occurred_at");--> statement-breakpoint
-- RLS like every shop-owned table.
ALTER TABLE "analytics_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "analytics_events_shop" ON "analytics_events" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
