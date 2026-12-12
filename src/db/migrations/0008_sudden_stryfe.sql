CREATE TABLE "platform_invoice_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"shop_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"description" varchar(200) NOT NULL,
	"quantity" integer DEFAULT 1 NOT NULL,
	"amount" bigint NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_invoice_lines_kind_check" CHECK (kind in ('subscription', 'setup', 'mall_fee', 'adjustment')),
	CONSTRAINT "platform_invoice_lines_qty_check" CHECK ("platform_invoice_lines"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "platform_invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"period" varchar(7) NOT NULL,
	"number" varchar(20) NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"total" bigint NOT NULL,
	"due_at" timestamp with time zone,
	"issued_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"payment_ref" varchar(120),
	"payment_url" text,
	"payment_expires_at" timestamp with time zone,
	"past_due_applied_at" timestamp with time zone,
	"suspend_applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_invoices_number_unique" UNIQUE("number"),
	CONSTRAINT "platform_invoices_status_check" CHECK (status in ('draft', 'issued', 'paid', 'void')),
	CONSTRAINT "platform_invoices_period_check" CHECK ("platform_invoices"."period" ~ '^[0-9]{4}-[0-9]{2}$')
);
--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "billing_email" varchar(254);--> statement-breakpoint
ALTER TABLE "platform_invoice_lines" ADD CONSTRAINT "platform_invoice_lines_invoice_id_platform_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."platform_invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_invoice_lines_invoice_idx" ON "platform_invoice_lines" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_shop_period" ON "platform_invoices" USING btree ("shop_id","period") WHERE "platform_invoices"."status" <> 'void';--> statement-breakpoint
CREATE INDEX "platform_invoices_status_due_idx" ON "platform_invoices" USING btree ("status","due_at");