-- Vouchers, the customer export and the shop's own panel logo become plan limits. Values already set win.
UPDATE "plans" SET "limits" =
  jsonb_build_object(
    'vouchers', "code" <> 'mulai',
    'customer_export', "code" <> 'mulai',
    'custom_logo', "code" = 'multichannel'
  ) || "limits";
