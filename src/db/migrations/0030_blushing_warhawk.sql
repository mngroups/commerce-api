CREATE TABLE "shipping_quotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"cart_id" uuid NOT NULL,
	"fingerprint" char(64) NOT NULL,
	"courier_code" varchar(40) NOT NULL,
	"courier_name" varchar(60) NOT NULL,
	"service_code" varchar(40) NOT NULL,
	"service_name" varchar(60) NOT NULL,
	"cost" bigint NOT NULL,
	"etd_days" varchar(20) NOT NULL,
	"cod_available" boolean DEFAULT false NOT NULL,
	"cod_fee" bigint DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shipping_quotes_money_check" CHECK ("shipping_quotes"."cost" >= 0 and "shipping_quotes"."cod_fee" >= 0)
);
--> statement-breakpoint
CREATE TABLE "shop_shipping_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"provider" varchar(40) DEFAULT 'biteship' NOT NULL,
	"credentials_enc" text NOT NULL,
	"webhook_secret_enc" text NOT NULL,
	"mode" text NOT NULL,
	"couriers" text[] NOT NULL,
	"pickup" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_webhook_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shop_shipping_accounts_mode_check" CHECK (mode in ('sandbox', 'live')),
	CONSTRAINT "shop_shipping_accounts_status_check" CHECK (status in ('active', 'disconnected'))
);
--> statement-breakpoint
ALTER TABLE "shipments" DROP CONSTRAINT "shipments_status_check";--> statement-breakpoint
ALTER TABLE "shipments" DROP CONSTRAINT "shipments_money_check";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "tracking_url" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "courier_code" varchar(40);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "service_code" varchar(40);--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "cod_fee" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "shipping_account_id" uuid;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "external_id" varchar(80);--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "tracking_url" text;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "failure" varchar(40);--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shipping_quotes" ADD CONSTRAINT "shipping_quotes_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "public"."carts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shipping_quotes_lookup_idx" ON "shipping_quotes" USING btree ("shop_id","cart_id","fingerprint");--> statement-breakpoint
CREATE INDEX "shipping_quotes_expires_idx" ON "shipping_quotes" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_shipping_accounts_one_active" ON "shop_shipping_accounts" USING btree ("shop_id") WHERE "shop_shipping_accounts"."status" = 'active';--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_shipping_account_id_shop_shipping_accounts_id_fk" FOREIGN KEY ("shipping_account_id") REFERENCES "public"."shop_shipping_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shipments_external_idx" ON "shipments" USING btree ("shipping_account_id","external_id");--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_status_check" CHECK (status in ('booking', 'pending', 'picked_up', 'in_transit', 'delivered', 'returning', 'failed', 'returned'));--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_money_check" CHECK ("shipments"."cost" >= 0 and "shipments"."cod_amount" >= 0 and "shipments"."cod_fee" >= 0);