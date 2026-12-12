CREATE TABLE "plans" (
	"code" varchar(20) PRIMARY KEY NOT NULL,
	"name" varchar(80) NOT NULL,
	"monthly_price" bigint NOT NULL,
	"setup_price" bigint NOT NULL,
	"mall_fee_bps" integer NOT NULL,
	"limits" jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_fee_check" CHECK ("plans"."mall_fee_bps" between 0 and 10000)
);
--> statement-breakpoint
CREATE TABLE "shop_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"plan_code" varchar(20) NOT NULL,
	"status" text NOT NULL,
	"current_period_start" timestamp with time zone NOT NULL,
	"current_period_end" timestamp with time zone NOT NULL,
	"activated_at" timestamp with time zone,
	"mall_fee_bps_override" integer,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shop_subscriptions_status_check" CHECK (status in ('trial', 'active', 'past_due', 'cancelled')),
	CONSTRAINT "shop_subscriptions_override_check" CHECK ("shop_subscriptions"."mall_fee_bps_override" is null or "shop_subscriptions"."mall_fee_bps_override" between 0 and 10000)
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "platform_fee_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "timezone" varchar(40) DEFAULT 'Asia/Makassar' NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_subscriptions" ADD CONSTRAINT "shop_subscriptions_plan_code_plans_code_fk" FOREIGN KEY ("plan_code") REFERENCES "public"."plans"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shop_subscriptions_one_current" ON "shop_subscriptions" USING btree ("shop_id") WHERE status in ('trial', 'active', 'past_due');--> statement-breakpoint
CREATE INDEX "shop_subscriptions_shop_created_idx" ON "shop_subscriptions" USING btree ("shop_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_fee_check" CHECK ("orders"."platform_fee_bps" between 0 and 10000);--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_timezone_check" CHECK (timezone in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura'));