ALTER TABLE "shop_shipping_accounts" ADD COLUMN "quota_problem" jsonb;--> statement-breakpoint
ALTER TABLE "shop_shipping_accounts" ADD COLUMN "biteship_plan" text DEFAULT 'starter' NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_shipping_accounts" ADD CONSTRAINT "shop_shipping_accounts_biteship_plan_check" CHECK (biteship_plan in ('starter', 'grow', 'scale', 'enterprise'));