CREATE TABLE "shop_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" varchar(80) NOT NULL,
	"key_prefix" char(12) NOT NULL,
	"key_hash" char(64) NOT NULL,
	"scopes" text[] NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shop_api_keys_key_hash_unique" UNIQUE("key_hash"),
	CONSTRAINT "shop_api_keys_scopes_check" CHECK (cardinality(scopes) > 0 and scopes <@ array['orders:create', 'stock:receive']::text[])
);
--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_payment_method_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_payment_method_check" CHECK (payment_method in ('manual_transfer', 'marketplace', 'xendit', 'cod', 'seller_credit'));