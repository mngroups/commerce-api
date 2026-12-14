CREATE TABLE "platform_categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" varchar(60) NOT NULL,
	"name" varchar(80) NOT NULL,
	"parent_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_categories_slug_unique" UNIQUE("slug"),
	CONSTRAINT "platform_categories_not_own_parent" CHECK ("platform_categories"."id" <> "platform_categories"."parent_id")
);
--> statement-breakpoint
ALTER TABLE "platform_categories" ADD CONSTRAINT "platform_categories_parent_id_platform_categories_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."platform_categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "products_search_idx" ON "products" USING gin (to_tsvector('simple', coalesce("name", '') || ' ' || coalesce("description", '')));