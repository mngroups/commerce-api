CREATE TABLE "shop_consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"version" text NOT NULL,
	"text_sha256" text NOT NULL,
	"accepted_by_user_id" text NOT NULL,
	"accepted_by_name" text NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by_user_id" text,
	"withdrawn_by_name" text,
	CONSTRAINT "shop_consents_kind_check" CHECK (kind in ('auto_refund'))
);
--> statement-breakpoint
CREATE INDEX "shop_consents_shop_idx" ON "shop_consents" USING btree ("shop_id","kind","accepted_at" DESC NULLS LAST);
--> statement-breakpoint
-- RLS like every shop-owned table.
ALTER TABLE "shop_consents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shop_consents_shop" ON "shop_consents" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
