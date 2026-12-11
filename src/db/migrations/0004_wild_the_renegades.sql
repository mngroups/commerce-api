ALTER TABLE "orders" DROP CONSTRAINT "orders_payment_method_check";--> statement-breakpoint
ALTER TABLE "shop_payment_accounts" ADD COLUMN "last_webhook_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_account_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_ref" varchar(120);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_url" text;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_payment_account_id_shop_payment_accounts_id_fk" FOREIGN KEY ("payment_account_id") REFERENCES "public"."shop_payment_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shop_payment_accounts_one_active" ON "shop_payment_accounts" USING btree ("shop_id") WHERE "shop_payment_accounts"."status" = 'active';--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_payment_method_check" CHECK (payment_method in ('manual_transfer', 'marketplace', 'xendit'));