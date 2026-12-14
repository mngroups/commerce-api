-- F6 (prepared): shipments follow the shop that created them; links follow the order's shop.
ALTER TABLE "shipments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shipments_shop" ON "shipments" USING (operator_shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (operator_shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "shipment_orders" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "shipment_orders_shop" ON "shipment_orders" USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid) WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
