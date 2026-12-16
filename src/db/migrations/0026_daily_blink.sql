CREATE TABLE "shop_themes" (
	"shop_id" uuid NOT NULL,
	"theme_id" varchar(40) NOT NULL,
	"granted_by" varchar(120) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shop_themes_shop_id_theme_id_pk" PRIMARY KEY("shop_id","theme_id")
);
--> statement-breakpoint
CREATE TABLE "theme_versions" (
	"theme_id" varchar(40) NOT NULL,
	"version" integer NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_by" varchar(120) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "theme_versions_theme_id_version_pk" PRIMARY KEY("theme_id","version")
);
--> statement-breakpoint
ALTER TABLE "shop_themes" ADD CONSTRAINT "shop_themes_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;