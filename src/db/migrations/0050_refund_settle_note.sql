ALTER TABLE "orders" ADD COLUMN "paid_ref" varchar(120);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "sweep_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_refunds" ADD COLUMN "settle_note" text;