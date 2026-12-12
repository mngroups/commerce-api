ALTER TABLE "platform_invoices" DROP CONSTRAINT "platform_invoices_shop_period";--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD COLUMN "payment_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD COLUMN "past_due_applied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD COLUMN "suspend_applied_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_shop_period" ON "platform_invoices" USING btree ("shop_id","period") WHERE "platform_invoices"."status" <> 'void';