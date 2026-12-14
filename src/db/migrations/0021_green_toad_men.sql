CREATE TABLE "shipment_orders" (
	"shipment_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"shop_id" uuid NOT NULL,
	CONSTRAINT "shipment_orders_shipment_id_order_id_pk" PRIMARY KEY("shipment_id","order_id")
);
--> statement-breakpoint
CREATE TABLE "shipments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_shop_id" uuid NOT NULL,
	"provider_kind" text NOT NULL,
	"provider" varchar(60) NOT NULL,
	"service" varchar(60) NOT NULL,
	"tracking_number" varchar(64),
	"status" text DEFAULT 'pending' NOT NULL,
	"cost" bigint DEFAULT 0 NOT NULL,
	"cod_amount" bigint DEFAULT 0 NOT NULL,
	"courier_ref" uuid,
	"proof" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shipments_provider_kind_check" CHECK (provider_kind in ('aggregator', 'seller_own', 'pickup', 'local_network')),
	CONSTRAINT "shipments_status_check" CHECK (status in ('pending', 'picked_up', 'in_transit', 'delivered', 'failed', 'returned')),
	CONSTRAINT "shipments_money_check" CHECK ("shipments"."cost" >= 0 and "shipments"."cod_amount" >= 0)
);
--> statement-breakpoint
ALTER TABLE "shipment_orders" ADD CONSTRAINT "shipment_orders_shipment_id_shipments_id_fk" FOREIGN KEY ("shipment_id") REFERENCES "public"."shipments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shipment_orders" ADD CONSTRAINT "shipment_orders_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_operator_shop_id_shops_id_fk" FOREIGN KEY ("operator_shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shipment_orders_order_idx" ON "shipment_orders" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "shipments_operator_idx" ON "shipments" USING btree ("operator_shop_id","created_at" DESC NULLS LAST);