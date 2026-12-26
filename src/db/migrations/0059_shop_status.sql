CREATE TABLE "shop_status_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	CONSTRAINT "shop_status_events_status_check" CHECK (status in ('active', 'suspended')),
	CONSTRAINT "shop_status_events_reason_check" CHECK (reason is null or reason in ('overdue', 'operator'))
);
--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "suspended_reason" text;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shop_status_events" ADD CONSTRAINT "shop_status_events_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shop_status_events_shop_at_idx" ON "shop_status_events" USING btree ("shop_id","at");