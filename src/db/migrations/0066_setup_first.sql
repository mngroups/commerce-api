ALTER TABLE "platform_invoices" DROP CONSTRAINT "platform_invoices_kind_check";--> statement-breakpoint
ALTER TABLE "shop_subscriptions" DROP CONSTRAINT "shop_subscriptions_status_check";--> statement-breakpoint
DROP INDEX "shop_subscriptions_one_current";--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD COLUMN "upfront_batch" uuid;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "setup_billed_upfront" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "opened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "opened_by" text;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "opened_unpaid" boolean;--> statement-breakpoint
CREATE UNIQUE INDEX "shop_subscriptions_one_current" ON "shop_subscriptions" USING btree ("shop_id") WHERE status in ('setup', 'trial', 'active', 'past_due');--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD CONSTRAINT "platform_invoices_kind_check" CHECK (kind in ('monthly', 'addon', 'upfront'));--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD CONSTRAINT "shop_subscriptions_status_check" CHECK (status in ('setup', 'trial', 'active', 'past_due', 'cancelled'));