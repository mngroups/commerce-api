# Commerce API

The Monexa commerce core: multi-tenant catalog, stock, cart, checkout, orders, vouchers and ledger. Seller routes live under `/v1` (staff JWT from monexa-auth, active org = shop); buyer and storefront routes under `/store/v1`. Created from `monexa-api-template`; see the design in `../docs/superpowers/specs/2026-12-09-commerce-platform-design.md`. The stack is Fastify 5 on [`@mono/server-kit`](../mono-server-kit), with:
- central OIDC auth, RBAC and the response envelope;
- PostgreSQL + Drizzle;
- Zod schemas as the single source for validation, serialization and OpenAPI;
- Vitest with 80% coverage enforced;
- Docker **or** Vercel deployment, chosen per app.

## Quick start

Registry access is the same as in the FE template:
- Set `export GITLAB_PACKAGE_GROUP_ID="123456"` in your shell profile.
- Create a personal GitLab token with `read_package_registry`.
  - On macOS, save it in Keychain Access as a password item named `monexa-gitlab-npm`, with the username from `id -un` as the account.
  - Elsewhere, provide it as `GITLAB_NPM_TOKEN`.
- `pnpm registry:run <args>` runs pnpm with a temporary npm config that is deleted when pnpm exits. Never commit a token or a generated `.npmrc`.

Update every `@mono/*` package to its latest release in one go with `pnpm deps:mono` (runs `pnpm update "@mono/*" --latest` through `registry:run`), then run the full check before committing.

```bash
pnpm registry:run install    # or: pnpm registry:run add <pkg>
docker compose up -d         # Postgres :5432, MinIO :9002 (console :9003), bucket monexa-dev
pnpm dev:issuer              # stand-in for the central auth service on :9000
cp .env.example .env
pnpm db:migrate
pnpm seed:demo               # "Toko Contoh": 6 products, stock, voucher HEMAT10
pnpm dev                     # http://localhost:8080
pnpm worker                  # outbox + order expiry (or call /internal/cron/* by hand)
```

Dev users (`dev/issuer.json`, all in shop `Toko Contoh`): `owner` / `owner123` (`shop:all`), `staff` / `staff123` (orders + products), `operator` / `operator123` (`platform:all`, creates shops).

## How the commerce core fits together

- **Tenancy.** A shop belongs to a monexa-auth org (`shops.org_id`); one org can own many shops. Seller code takes the active shop from `await shopCallerOf(request)` (the `X-Omza-Shop` header, checked against the caller's org and shop access) and queries inside `withShop(db, shopId, fn)`, which switches to the `commerce_app` role so Postgres RLS hides other shops' rows. `withSystem` (RLS off) is only for platform-wide tables and cross-shop flows (cart, checkout, webhooks); every call carries a `// system:` comment saying why, and a test enforces it.
- **Store API** (`/store/v1`, `src/store/scope.ts`). Public to the staff JWT hook. The storefront server forwards the buyer's host as `x-shop-host` (or `?shop=<slug>` for the mall), the cart token as `x-cart-token`, and the buyer session as `authorization: Buyer <token>`.
- **Money and stock.** Integer rupiah. `ledger_entries` is append-only. Stock changes only through `recordMovement`, and checkout reserves stock until payment or expiry.
- **Orders.** Every status change goes through `transitionOrder` (`src/features/orders/state-machine.ts` has the table). Payment, by seller confirm or gateway webhook, goes through `confirmPaid`, which is idempotent.
- **Background work.** Writes enqueue rows in `outbox` in the same transaction. The worker (Docker) or Vercel Schedules drains them and expires unpaid orders; on Vercel the API also drains them right after each write. Correctness never depends on the timing: expired reservations stop counting at checkout.
- **Ports.** `src/ports/` holds the payment, shipping, notification and channel interfaces. Shipped: manual transfer and Xendit Invoice, a flat shipping rate, Biteship couriers, and SMTP/console mail.
- **Payments.** One shop per checkout. A shop that connected its own Xendit account (`PUT /v1/shop/payment-account`, keys sealed with `PAYMENT_CREDENTIALS_KEY`) gets Xendit's hosted invoice; every other shop uses manual transfer. A shop still in masa awal (not sandbox) can only connect a gateway that can refund (Midtrans, not Xendit yet). The invoice is created after the checkout transaction commits; `POST /store/v1/orders/:token/pay` creates or returns it later if Xendit was down. Xendit calls back on `/store/v1/payments/webhook/xendit/<account id>`, verified with that account's callback token before anything is written. For local e2e, run `pnpm dev:fake-xendit` and point `XENDIT_BASE_URL` at it.
- **Couriers.** A shop connects its own Biteship account (`PUT /v1/shop/shipping-account`, key sealed with `PAYMENT_CREDENTIALS_KEY`); every other shop, and every checkout while Biteship cannot answer, uses the flat rate. Prices shown at checkout are kept for an hour in `shipping_quotes`. Booking writes a `booking` shipment first, then calls Biteship outside the transaction with the shipment id as `reference_id`, so a lost answer is settled by asking again with the same reference. A booking refused as a duplicate is never sent again, because Biteship frees the reference once the first courier is cancelled: the webhook or the seller (`POST /v1/orders/:id/courier/link`) names the order instead. Biteship calls back on `/store/v1/shipping/webhook/biteship/<account id>` with the secret header; the body only names an order, and its state is read from Biteship. `applyCourierOrder` is the only place where that state reaches the order and the ledger. For local e2e, run `pnpm dev:fake-biteship` and point `BITESHIP_BASE_URL` at it.

## Adding a feature

Each feature under `src/features/<name>/` has:

| File            | Holds                                                            |
| --------------- | ---------------------------------------------------------------- |
| `schema.ts`     | Zod request/response schemas, the single source of truth         |
| `repository.ts` | Drizzle queries only                                             |
| `service.ts`    | Business logic. No Fastify, no SQL                               |
| `routes.ts`     | Validate, `requirePermission`, call the service, `reply.ok(...)` |

Then:
1. Add the table to `src/db/schema/` and run `pnpm db:generate`.
2. Add the permission strings to `src/permissions.ts`.
3. Register the routes in `src/app.ts`.
4. Run `pnpm openapi`. A test fails while `openapi/openapi.json` is stale.

In routes that have a response schema, **call** `reply.ok(...)` and don't `return` it. The exception is a streamed response (the CSV export): it must `return reply`, or Fastify ends the response empty.

## Environment

| Variable                                              | Default                    | Notes                                                                                                                                                                                                |
| ----------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                | `8080`                     |                                                                                                                                                                                                      |
| `LOG_LEVEL`                                           | `info`                     |                                                                                                                                                                                                      |
| `DATABASE_URL`                                        | required                   | On Vercel, use a pooler (PgBouncer transaction mode or the provider's pooler)                                                                                                                        |
| `DB_POOL_MAX`                                         | `10`                       | Use 1–3 on Vercel                                                                                                                                                                                    |
| `AUTH_MODE`                                           | required                   | `credentials` or `sso`                                                                                                                                                                               |
| `AUTH_ISSUER`, `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` | required                   | The central OIDC client for this app                                                                                                                                                                 |
| `AUTH_REDIRECT_URIS`                                  | –                          | `sso`: comma-separated FE callback URLs                                                                                                                                                              |
| `AUTH_IDP_HINT`                                       | –                          | `sso`: e.g. `google`                                                                                                                                                                                 |
| `AUTH_ORG_HINT`                                       | –                          | `sso`: the client org's slug (one deployment = one client). monexa-auth shows its logo on the login page and signs the user into it                                                                  |
| `AUTH_POST_LOGOUT_REDIRECT_URI`                       | –                          | `sso`: where global logout returns to                                                                                                                                                                |
| `CORS_ORIGINS`                                        | –                          | Comma-separated. Leave empty for no CORS, since the FE calls this API from the server                                                                                                                |
| `RATE_LIMIT_MAX` / `LOGIN_RATE_LIMIT_MAX`             | `300` / `10`               | Per minute. Keyed by user when authenticated, by username on `/v1/auth/login`, and by client IP otherwise. The login limit also covers `/v1/auth/callback`. `/health` and `/ready` are never limited |
| `TRUST_PROXY`                                         | `false`                    | Set to `true` behind a proxy that sets `X-Forwarded-For` (load balancer, Vercel), so anonymous limits use the real client IP                                                                         |
| `S3_BUCKET`, `S3_REGION`                              | required                   |                                                                                                                                                                                                      |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE`                  | – / `false`                | For S3-compatible storage such as MinIO                                                                                                                                                              |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`            | –                          | Set both or neither. With neither, the AWS credential chain is used                                                                                                                                  |
| `UPLOAD_MAX_BYTES`, `UPLOAD_ALLOWED_TYPES`            | `10485760`, pdf/jpeg/png   | Limits for presigned uploads                                                                                                                                                                         |
| `CRON_SECRET`                                         | required                   | At least 16 characters. The bearer that Vercel Schedules sends to `/internal/cron/*`                                                                                                                 |
| `REPORTS_SECRET`                                      | –                          | At least 32 characters. The bearer Monexa Insight sends to `GET /internal/reports/platform` (shops, subscriptions, MN's invoices; demo shops left out). Unset: no such route                         |
| `WORKER_INTERVAL_MS`                                  | `5000`                     | Docker worker loop                                                                                                                                                                                   |
| `SMTP_URL`, `MAIL_FROM`                               | – / `Monexa <…>`           | Mail for OTP and order notices. Required in production. Unset in dev: messages are logged                                                                                                            |
| `SINGLE_SHOP_ID`                                      | –                          | Jual putus: pins the Store API to this shop and disables creating shops                                                                                                                              |
| `PLATFORM_HOST_SUFFIX`                                | –                          | SaaS: `<slug><suffix>` hosts resolve to that shop, e.g. `.monexa.shop`                                                                                                                               |
| `OTP_TTL_SECONDS`, `BUYER_SESSION_DAYS`               | `300`, `30`                | Buyer login                                                                                                                                                                                          |
| `MEDIA_BASE_URL`                                      | –                          | Public base for product media keys (CDN or bucket URL)                                                                                                                                               |
| `PAYMENT_CREDENTIALS_KEY`                             | –                          | Base64, 32 bytes (`openssl rand -base64 32`). Seals each shop's gateway keys. Unset: online payment is off and every shop uses manual transfer. Changing it means every shop reconnects              |
| `PUBLIC_API_URL`                                      | –                          | Public origin of this API, used in the webhook URL a seller pastes into Xendit. Unset: the request's origin                                                                                          |
| `XENDIT_BASE_URL`                                     | `https://api.xendit.co`    | Only for local e2e against `pnpm dev:fake-xendit`                                                                                                                                                    |
| `BITESHIP_BASE_URL`                                   | `https://api.biteship.com` | Only for local e2e against `pnpm dev:fake-biteship`                                                                                                                                                  |
| `SHIPPING_SANDBOX_CHECKOUT`                           | `false`                    | Lets a Biteship test key serve real orders, for local runs. Refused in production                                                                                                                    |

An empty value counts as unset. A bad env fails at boot, and the error names the keys but never their values.

## Auth modes

| App needs             | `AUTH_MODE`   | `AUTH_IDP_HINT` | Central service config                                                 |
| --------------------- | ------------- | --------------- | ---------------------------------------------------------------------- |
| In-app login form     | `credentials` | –               | –                                                                      |
| Monexa single sign-on | `sso`         | –               | Client registered with the FE callback URL                             |
| Google login required | `sso`         | `google`        | Client accepts only the Google IdP (and optionally a Workspace domain) |

Permissions come from the token's `permissions` claim, which the central service manages per client. A change takes effect at the next token refresh.

## Deployment

See [`docs/deploy.md`](docs/deploy.md) for the commerce setup: the API and worker on Docker, single-shop on Vercel, the database role grant, and the business prerequisites. The template notes below still apply.

- **Vercel:** Git integration, with a preview per branch and production on `main`. `vercel.json` writes `.npmrc` to `/tmp` through `scripts/write-npmrc.sh` (never into the deployed directory), serves only the empty `public/` as static files, and routes everything else to `api/index.ts`. Set `GITLAB_NPM_TOKEN` and `GITLAB_PACKAGE_GROUP_ID` in Vercel, and put the function region next to the database.
  - **Migrations** run in the build (`scripts/vercel-build.sh`), but **only for production**. Previews skip them, because a preview would otherwise apply an unreviewed branch's migrations to the Preview database, which is often the production one.
  - Set `MIGRATE_ON_PREVIEW=true` only when previews have their own database.
  - Set `MIGRATION_DATABASE_URL` to a direct connection when `DATABASE_URL` points at a transaction pooler.
- **Docker:**

  ```bash
  docker build --secret id=gitlab_npm_token,env=GITLAB_NPM_TOKEN --build-arg GITLAB_PACKAGE_GROUP_ID=... -t api .
  ```

  Run migrations as a release step before rollout: `node dist/db/migrate.js` in the image, or the **Migrate** GitHub workflow. Then start the container.

Use Vercel for small, internal or bursty apps. Use Docker for steady high traffic, long requests, or when you need workers.

Migrations never run at boot.

## Scripts

`registry:run`, `dev`, `dev:issuer`, `build`, `start`, `db:generate`, `db:migrate`, `db:studio`, `openapi`, `lint`, `typecheck`, `test:coverage`, `worker` (outbox + expiry loop), `shop:create` (a new shop for an existing org), `seed:demo` (idempotent demo data), `seed:showcase` (the demo shop; `--refresh` updates its photos and look), `theme:import` (a custom theme for one shop, below).

### Custom themes

A theme is a JSON manifest: colours and layout names from the lists in `@mono/commerce`, never code. `scripts/fixtures/theme-example.json` is a complete one.

```bash
pnpm theme:import toko-ani.json --grant toko-ani
```

It checks the manifest (contrast included), stores it as the next version of that theme id, lets the shop pick it in Tampilan toko, and refreshes the stores that already publish it. No deploy is needed. MN operators do the same in the admin (Tema toko, `/v1/platform/themes`), where they can also preview a theme on a store before saving it. Versions never change: to roll back, import the older manifest again. Revoking (in the admin) takes the theme off the shop's list; a store already using it keeps its look until the seller saves another one.
