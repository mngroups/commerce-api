ALTER TABLE "orders" ADD COLUMN "buyer_phone_e164" varchar(20);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cod_reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shop_shipping_accounts" ADD COLUMN "cod_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_shipping_accounts" ADD COLUMN "cod_limit" bigint DEFAULT 1000000 NOT NULL;--> statement-breakpoint
CREATE INDEX "orders_shop_phone_idx" ON "orders" USING btree ("shop_id","buyer_phone_e164");--> statement-breakpoint
ALTER TABLE "shop_shipping_accounts" ADD CONSTRAINT "shop_shipping_accounts_cod_limit_check" CHECK (cod_limit between 10000 and 15000000);