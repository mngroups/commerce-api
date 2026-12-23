CREATE TABLE "order_refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"provider" varchar(20) NOT NULL,
	"status" text NOT NULL,
	"gateway_ref" varchar(120),
	"failure" varchar(200),
	"settled_at" timestamp with time zone,
	"settled_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_refunds_order_unique" UNIQUE("order_id"),
	CONSTRAINT "order_refunds_status_check" CHECK (status in ('requested', 'succeeded', 'failed', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "buyer_protected" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "ship_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "ship_deadline_extended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "ship_reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "deadline_missed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "deadline_miss" text;--> statement-breakpoint
ALTER TABLE "order_refunds" ADD CONSTRAINT "order_refunds_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_refunds_status_idx" ON "order_refunds" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "orders_ship_deadline_idx" ON "orders" USING btree ("status","ship_deadline_at");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_deadline_miss_check" CHECK (deadline_miss is null or deadline_miss in ('missed', 'quota'));--> statement-breakpoint
-- RLS like every shop-owned table.
ALTER TABLE "order_refunds" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "order_refunds_shop" ON "order_refunds" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
