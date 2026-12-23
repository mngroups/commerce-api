CREATE TABLE "addon_purchases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"addon_id" uuid NOT NULL,
	"addon_name" varchar(80) NOT NULL,
	"price" bigint NOT NULL,
	"invoice_id" uuid NOT NULL,
	"status" text DEFAULT 'awaiting_payment' NOT NULL,
	"answers" jsonb NOT NULL,
	"operator_note" text,
	"operator_note_at" timestamp with time zone,
	"cancel_reason" varchar(200),
	"bought_by" text NOT NULL,
	"paid_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "addon_purchases_status_check" CHECK (status in ('awaiting_payment', 'queued', 'in_progress', 'done', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "addons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(60) NOT NULL,
	"name" varchar(80) NOT NULL,
	"summary" varchar(160) NOT NULL,
	"description" text NOT NULL,
	"price" bigint NOT NULL,
	"form_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "addons_code_unique" UNIQUE("code"),
	CONSTRAINT "addons_price_check" CHECK ("addons"."price" > 0),
	CONSTRAINT "addons_code_check" CHECK ("addons"."code" ~ '^[a-z0-9-]+$')
);
--> statement-breakpoint
ALTER TABLE "platform_invoice_lines" DROP CONSTRAINT "platform_invoice_lines_kind_check";--> statement-breakpoint
DROP INDEX "platform_invoices_shop_period";--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD COLUMN "kind" text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "addon_purchases" ADD CONSTRAINT "addon_purchases_addon_id_addons_id_fk" FOREIGN KEY ("addon_id") REFERENCES "public"."addons"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "addon_purchases" ADD CONSTRAINT "addon_purchases_invoice_id_platform_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."platform_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "addon_purchases_open" ON "addon_purchases" USING btree ("shop_id","addon_id") WHERE "addon_purchases"."status" = 'awaiting_payment';--> statement-breakpoint
CREATE UNIQUE INDEX "addon_purchases_invoice" ON "addon_purchases" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "addon_purchases_status_created_idx" ON "addon_purchases" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_invoices_shop_period" ON "platform_invoices" USING btree ("shop_id","period") WHERE "platform_invoices"."kind" = 'monthly' and "platform_invoices"."status" <> 'void';--> statement-breakpoint
ALTER TABLE "platform_invoice_lines" ADD CONSTRAINT "platform_invoice_lines_kind_check" CHECK (kind in ('subscription', 'setup', 'mall_fee', 'adjustment', 'addon'));--> statement-breakpoint
ALTER TABLE "platform_invoices" ADD CONSTRAINT "platform_invoices_kind_check" CHECK (kind in ('monthly', 'addon'));