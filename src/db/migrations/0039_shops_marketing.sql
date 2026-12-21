ALTER TABLE "shops" ADD COLUMN "marketing" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
-- Growth features become plan limits (missing key reads false): analytics, SEO overrides, server events, catalog feed.
UPDATE "plans" SET "limits" =
  "limits" || jsonb_build_object(
    'analytics_advanced', "code" <> 'mulai',
    'seo_overrides', "code" <> 'mulai',
    'server_events', "code" <> 'mulai',
    'catalog_feed', "code" <> 'mulai'
  );
