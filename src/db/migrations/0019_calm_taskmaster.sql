CREATE TABLE "price_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"code" varchar(32) NOT NULL,
	"audience" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "price_lists_shop_code" UNIQUE("shop_id","code"),
	CONSTRAINT "price_lists_code_check" CHECK ("price_lists"."code" <> 'retail'),
	CONSTRAINT "price_lists_audience_check" CHECK (audience in ('all', 'business'))
);
--> statement-breakpoint
CREATE TABLE "variant_prices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"price_list_id" uuid NOT NULL,
	"unit" varchar(16) NOT NULL,
	"min_qty" integer DEFAULT 1 NOT NULL,
	"price" bigint NOT NULL,
	CONSTRAINT "variant_prices_tier" UNIQUE("variant_id","price_list_id","unit","min_qty"),
	CONSTRAINT "variant_prices_min_qty_check" CHECK ("variant_prices"."min_qty" >= 1),
	CONSTRAINT "variant_prices_price_check" CHECK ("variant_prices"."price" >= 0)
);
--> statement-breakpoint
CREATE TABLE "variant_units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"unit" varchar(16) NOT NULL,
	"factor" integer NOT NULL,
	"barcode" varchar(64),
	CONSTRAINT "variant_units_variant_unit" UNIQUE("variant_id","unit"),
	CONSTRAINT "variant_units_factor_check" CHECK ("variant_units"."factor" > 1)
);
--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "barcode" varchar(64);--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "base_unit" varchar(16) DEFAULT 'pcs' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "unit" varchar(16) DEFAULT 'pcs' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "unit_factor" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "price_list" varchar(32) DEFAULT 'retail' NOT NULL;--> statement-breakpoint
ALTER TABLE "variant_prices" ADD CONSTRAINT "variant_prices_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variant_prices" ADD CONSTRAINT "variant_prices_price_list_id_price_lists_id_fk" FOREIGN KEY ("price_list_id") REFERENCES "public"."price_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variant_units" ADD CONSTRAINT "variant_units_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "variant_units_shop_barcode" ON "variant_units" USING btree ("shop_id","barcode") WHERE "variant_units"."barcode" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "variants_shop_barcode" ON "variants" USING btree ("shop_id","barcode") WHERE "variants"."barcode" is not null;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_unit_factor_check" CHECK ("order_lines"."unit_factor" >= 1);