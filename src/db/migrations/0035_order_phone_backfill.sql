-- COD rules count a buyer by number, so old orders get the address phone in the form
-- `normalizePhone` (src/lib/phone.ts) gives new ones; null where it cannot be one.
-- backfill:start
UPDATE "orders" AS o SET "buyer_phone_e164" = p."e164"
FROM (
  SELECT "id", CASE
    WHEN s LIKE '+%' THEN s
    WHEN s LIKE '0%' THEN '+62' || substr(s, 2)
    WHEN s LIKE '62%' THEN '+' || s
    WHEN s LIKE '8%' THEN '+62' || s
  END AS "e164"
  FROM (
    SELECT "id", regexp_replace(regexp_replace(regexp_replace(
      "address" ->> 'phone', '[[:space:]().-]', '', 'g'), '^00', '+'), '^([+]?62)0', '\1') AS s
    FROM "orders"
    WHERE "buyer_phone_e164" IS NULL AND "address" ? 'phone'
  ) AS raw
) AS p
WHERE o."id" = p."id" AND p."e164" ~ '^[+][1-9][0-9]{7,14}$';
-- backfill:end
