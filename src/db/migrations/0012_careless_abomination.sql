CREATE TABLE "buyer_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"buyer_id" uuid NOT NULL,
	"label" varchar(40) NOT NULL,
	"recipient" varchar(100) NOT NULL,
	"phone" varchar(20) NOT NULL,
	"line1" varchar(255) NOT NULL,
	"district" varchar(100) NOT NULL,
	"city" varchar(100) NOT NULL,
	"province" varchar(100) NOT NULL,
	"postal_code" varchar(5) NOT NULL,
	"note" varchar(255) DEFAULT '' NOT NULL,
	"lat" numeric(9, 6),
	"lng" numeric(9, 6),
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "buyer_businesses" (
	"buyer_id" uuid PRIMARY KEY NOT NULL,
	"business_name" varchar(150) NOT NULL,
	"linked_shop_id" uuid,
	"verified_at" timestamp with time zone,
	"verified_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "buyer_merges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"survivor_id" uuid NOT NULL,
	"absorbed_id" uuid NOT NULL,
	"absorbed_email" varchar(254),
	"absorbed_phone_e164" varchar(16),
	"moved" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "buyers" ALTER COLUMN "email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "buyers" ADD COLUMN "phone_e164" varchar(16);--> statement-breakpoint
ALTER TABLE "buyers" ADD COLUMN "kind" text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "buyers" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "otp_codes" ADD COLUMN "channel" text DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE "otp_codes" ADD COLUMN "destination" varchar(254);--> statement-breakpoint
ALTER TABLE "buyer_addresses" ADD CONSTRAINT "buyer_addresses_buyer_id_buyers_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."buyers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buyer_businesses" ADD CONSTRAINT "buyer_businesses_buyer_id_buyers_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."buyers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buyer_merges" ADD CONSTRAINT "buyer_merges_survivor_id_buyers_id_fk" FOREIGN KEY ("survivor_id") REFERENCES "public"."buyers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "buyer_addresses_buyer_idx" ON "buyer_addresses" USING btree ("buyer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "buyer_addresses_one_default" ON "buyer_addresses" USING btree ("buyer_id") WHERE "buyer_addresses"."is_default";--> statement-breakpoint
ALTER TABLE "buyers" ADD CONSTRAINT "buyers_phone_e164_unique" UNIQUE("phone_e164");--> statement-breakpoint
ALTER TABLE "buyers" ADD CONSTRAINT "buyers_identity" CHECK ("buyers"."email" is not null or "buyers"."phone_e164" is not null);--> statement-breakpoint
ALTER TABLE "buyers" ADD CONSTRAINT "buyers_kind_check" CHECK (kind in ('person', 'business'));--> statement-breakpoint
ALTER TABLE "otp_codes" ADD CONSTRAINT "otp_codes_channel_check" CHECK (channel in ('email', 'whatsapp'));