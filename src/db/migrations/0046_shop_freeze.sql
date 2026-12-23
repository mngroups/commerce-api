CREATE TABLE "shop_protection_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"action" text NOT NULL,
	"reason" text,
	"note" text DEFAULT '' NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shop_protection_events_action_check" CHECK (action in ('freeze', 'unfreeze', 'graduate', 'trial'))
);
--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "orders_frozen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "orders_frozen_reason" text;--> statement-breakpoint
CREATE INDEX "shop_protection_events_shop_idx" ON "shop_protection_events" USING btree ("shop_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_frozen_reason_check" CHECK (orders_frozen_reason is null or orders_frozen_reason in ('missed_deadlines', 'refund_failed', 'operator'));--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_frozen_check" CHECK (("shops"."orders_frozen_at" is null) = ("shops"."orders_frozen_reason" is null));--> statement-breakpoint
-- RLS like every shop-owned table.
ALTER TABLE "shop_protection_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shop_protection_events_shop" ON "shop_protection_events" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
