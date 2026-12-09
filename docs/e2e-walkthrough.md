# End-to-end walkthrough

A manual check of the whole flow against real Postgres and the dev issuer. It was last run on 2026-12-09, and every step passed. Run it again before a release.

## Start the stack

```bash
docker compose up -d postgres
cp .env.example .env            # set PORT if 8080 is taken; WORKER_INTERVAL_MS=3000 speeds up step 10
pnpm db:migrate
pnpm seed:demo                  # Toko Contoh, slug `contoh`, voucher HEMAT10
pnpm build
pnpm dev:issuer &               # :9000, users owner/owner123, staff/staff123, operator/operator123
node --env-file=.env dist/server.js &
node --env-file=.env dist/jobs/worker.js &
API=http://localhost:8080
```

## Buyer side (Store API)

```bash
# 1. Products of one shop
curl -s "$API/store/v1/products?shop=contoh" | jq '.data.total'                     # 6
V1=$(curl -s "$API/store/v1/products/kaos-polos?shop=contoh" | jq -r '.data.variants[0].id')
V2=$(curl -s "$API/store/v1/products/tas-kanvas?shop=contoh" | jq -r '.data.variants[0].id')

# 2. Cart with two items
CART=$(curl -s -X POST $API/store/v1/cart | jq -r .data.token)
curl -s -X POST $API/store/v1/cart/items -H "x-cart-token: $CART" -H 'content-type: application/json' \
  -d "{\"variant_id\":\"$V1\",\"qty\":2}"
curl -s -X POST $API/store/v1/cart/items -H "x-cart-token: $CART" -H 'content-type: application/json' \
  -d "{\"variant_id\":\"$V2\",\"qty\":1}" | jq '.data.subtotal'                     # 245000
SHOP=$(curl -s $API/store/v1/cart -H "x-cart-token: $CART" | jq -r '.data.shops[0].shop_id')
ADDR='{"recipient":"Budi Santoso","phone":"081234567890","line1":"Jl. Mawar 1","district":"Tebet","city":"Jakarta Selatan","province":"DKI Jakarta","postal_code":"12810"}'

# 3. Shipping quote: one flat option at the shop's cost (15000)
curl -s -X POST $API/store/v1/shipping/quote -H 'content-type: application/json' \
  -d "{\"shop_id\":\"$SHOP\",\"cart_token\":\"$CART\",\"address\":$ADDR}" | jq '.data'

# 4. Checkout with HEMAT10 (10%, so 245000 − 24500 + 15000 = 235500)
RES=$(curl -s -X POST $API/store/v1/checkout -H 'content-type: application/json' -d "{\"cart_token\":\"$CART\",\"email\":\"budi@contoh.id\",\"address\":$ADDR,\"shipping\":{\"$SHOP\":{\"option_id\":\"flat\"}},\"vouchers\":{\"$SHOP\":\"HEMAT10\"},\"expected_total\":235500}")
echo "$RES" | jq '.data.orders[0] | {number, total, payment}'
# → INV/<yymmdd>/0001, "Transfer ke BCA 1234567890 a.n. Toko Contoh sebesar Rp235.500"
TOKEN=$(echo "$RES" | jq -r '.data.orders[0].status_token')

# 5. Order status by token (address masked)
curl -s $API/store/v1/orders/$TOKEN | jq '.data | {status, address_masked}'
# → pending_payment, "Budi, Jakarta Selatan, 08*******890"
```

## Seller side (back-office API)

```bash
AT=$(curl -s -X POST $API/v1/auth/login -H 'content-type: application/json' \
  -d '{"username":"owner","password":"owner123"}' | jq -r .data.access_token)
H="authorization: Bearer $AT"

# 6. The order is listed with channel own_store
OID=$(curl -s $API/v1/orders -H "$H" | jq -r '.data.items[0].id')

# 7. Confirm payment (a second call changes nothing), then the dashboard
curl -s -X POST $API/v1/orders/$OID/confirm-payment -H "$H" | jq '.data.ledger'
# → sale 245000, discount −24500, shipping_fee 15000
curl -s $API/v1/dashboard -H "$H" | jq '.data'                                      # revenue_month 220500

# 8. Ship with tracking
curl -s -X POST $API/v1/orders/$OID/ship -H "$H" -H 'content-type: application/json' \
  -d '{"courier":"JNE","tracking_number":"JNE0012345"}' | jq '.data.status'          # shipped

# 9. Customer export: a CSV with a BOM, and the buyer's email in it
curl -s $API/v1/customers/export -H "$H"
```

## Expiry (worker)

```bash
# 10. A second order expires and its stock comes back
curl -s -X PATCH $API/v1/shop/settings -H "$H" -H 'content-type: application/json' -d '{"order_expiry_hours":1}'
# ...place an order as in steps 2–4 (qty 3), then:
docker compose exec -T postgres psql -U monexa \
  -c "update orders set payment_expires_at = now() - interval '1 minute' where number like '%/0002';"
# Within one worker interval the order is `expired`, the buyer gets the expiry mail, and `available` is restored.
```

## Findings from the 2026-12-09 run (fixed)

- The customer list and CSV showed blanks for guests. They now fall back to the address on the buyer's latest order with that shop. After the final review, a guest checkout never writes the platform-wide buyer profile; only a logged-in buyer's checkout fills an empty profile.
- The "Menunggu pembayaran" mail showed the deadline as a raw ISO timestamp. It now reads like `10 Des 2026, 16.54 WITA`.
- `pnpm dev:issuer` printed the template's user names. It now lists owner, staff and operator.
