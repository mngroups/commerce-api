-- Vouchers and the customer export become plan limits. Values already set win.
UPDATE "plans" SET "limits" =
  jsonb_build_object('vouchers', "code" <> 'mulai', 'customer_export', "code" <> 'mulai') || "limits";
