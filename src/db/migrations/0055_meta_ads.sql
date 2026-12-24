CREATE TABLE "ad_spend_daily" (
	"shop_id" uuid NOT NULL,
	"ad_account_id" text NOT NULL,
	"date" date NOT NULL,
	"ad_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"adset_id" text,
	"ad_name" text,
	"adset_name" text,
	"campaign_name" text,
	"spend" numeric(16, 2) NOT NULL,
	"currency" varchar(3) NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_spend_daily_shop_id_ad_account_id_ad_id_date_pk" PRIMARY KEY("shop_id","ad_account_id","ad_id","date")
);
--> statement-breakpoint
CREATE TABLE "meta_ad_connections" (
	"shop_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"token_sealed" text NOT NULL,
	"token_expires_at" timestamp with time zone,
	"ad_account_id" text,
	"ad_account_name" text,
	"currency" varchar(3),
	"timezone_name" text,
	"connected_by" text NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_error" varchar(200),
	"spend_since" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meta_ad_connections" ADD CONSTRAINT "meta_ad_connections_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ad_spend_daily_shop_date_idx" ON "ad_spend_daily" USING btree ("shop_id","date");--> statement-breakpoint
-- RLS like every shop-owned table.
ALTER TABLE "meta_ad_connections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "meta_ad_connections_shop" ON "meta_ad_connections" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "ad_spend_daily" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "ad_spend_daily_shop" ON "ad_spend_daily" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
