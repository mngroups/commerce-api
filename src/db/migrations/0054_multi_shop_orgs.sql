CREATE TABLE "org_wide_members" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	CONSTRAINT "org_wide_members_org_id_user_id_pk" PRIMARY KEY("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "shop_access" (
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"shop_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	CONSTRAINT "shop_access_user_id_shop_id_pk" PRIMARY KEY("user_id","shop_id")
);
--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "org_id" uuid;--> statement-breakpoint
UPDATE "shops" SET "org_id" = "id";--> statement-breakpoint
ALTER TABLE "shops" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_access" ADD CONSTRAINT "shop_access_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shop_access_org_user_idx" ON "shop_access" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "shops_org_id_idx" ON "shops" USING btree ("org_id");