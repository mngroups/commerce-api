ALTER TABLE "analytics_events" ADD COLUMN "utm_content" varchar(100);--> statement-breakpoint
ALTER TABLE "analytics_events" ADD COLUMN "ad_id" varchar(100);--> statement-breakpoint
ALTER TABLE "analytics_events" ADD COLUMN "campaign_id" varchar(100);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "ad_click" jsonb;--> statement-breakpoint
UPDATE "plans" SET "limits" = "limits" || jsonb_build_object('ads_report', "code" <> 'mulai');
