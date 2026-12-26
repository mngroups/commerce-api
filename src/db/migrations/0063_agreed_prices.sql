ALTER TABLE "plans" ADD COLUMN "annual_price" bigint;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "price_from" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "setup_from" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "recommended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "agreed_monthly_price" bigint;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "agreed_annual_price" bigint;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "agreed_setup_price" bigint;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "billing_cycle" text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD COLUMN "prepaid_until" timestamp with time zone;--> statement-breakpoint
-- Every subscription, cancelled ones too, keeps its plan's prices of this moment. This runs
-- before any plan value changes. No yearly price was agreed: none existed until now.
UPDATE "shop_subscriptions" s SET "agreed_monthly_price" = p."monthly_price", "agreed_setup_price" = p."setup_price"
FROM "plans" p WHERE p."code" = s."plan_code";--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ALTER COLUMN "agreed_monthly_price" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ALTER COLUMN "agreed_setup_price" SET NOT NULL;--> statement-breakpoint
-- The new plan values: yearly is ten months; "mulai" where the price is a starting one.
UPDATE "plans" SET "annual_price" = 1790000 WHERE "code" = 'mulai';--> statement-breakpoint
UPDATE "plans" SET "annual_price" = 5490000, "setup_from" = true, "recommended" = "active" WHERE "code" = 'tumbuh';--> statement-breakpoint
UPDATE "plans" SET "price_from" = true, "setup_from" = true WHERE "code" = 'multichannel';--> statement-breakpoint
CREATE UNIQUE INDEX "plans_one_recommended" ON "plans" USING btree ("recommended") WHERE "plans"."recommended";--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_price_check" CHECK ("plans"."monthly_price" >= 0 and "plans"."setup_price" >= 0 and ("plans"."annual_price" is null or "plans"."annual_price" >= 0));--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD CONSTRAINT "shop_subscriptions_price_check" CHECK ("shop_subscriptions"."agreed_monthly_price" >= 0 and "shop_subscriptions"."agreed_setup_price" >= 0 and ("shop_subscriptions"."agreed_annual_price" is null or "shop_subscriptions"."agreed_annual_price" >= 0));--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD CONSTRAINT "shop_subscriptions_cycle_check" CHECK (billing_cycle in ('monthly', 'annual'));