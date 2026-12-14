ALTER TABLE "shops" ADD COLUMN "address" jsonb;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "lat" numeric(9, 6);--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "lng" numeric(9, 6);--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "region_code" varchar(13);--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "service_radius_m" integer;--> statement-breakpoint
CREATE INDEX "shops_lat_lng_idx" ON "shops" USING btree ("lat","lng");--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_coords_check" CHECK (("shops"."lat" is null) = ("shops"."lng" is null) and coalesce("shops"."lat" between -90 and 90 and "shops"."lng" between -180 and 180, true));--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_radius_check" CHECK ("shops"."service_radius_m" is null or "shops"."service_radius_m" between 1 and 100000);