# Deploying the commerce API

There are two shapes, chosen per client.

| Shape                     | Target           | Runs                                        | Background work                              |
| ------------------------- | ---------------- | ------------------------------------------- | -------------------------------------------- |
| **SaaS** (many shops)     | Docker           | API container + worker container + Postgres | The worker loop (`WORKER_INTERVAL_MS`)       |
| **Jual putus** (one shop) | Docker or Vercel | API (+ worker on Docker)                    | Worker, or Vercel Cron on `/internal/cron/*` |

Both shapes run the same code. A single-shop deployment is one tenant with `SINGLE_SHOP_ID` set.

## 1. Database

Postgres 16 or newer. Migrations create the `commerce_app` role and the row-level security policies (`src/db/migrations/0002_rls.sql`). Inside `withShop` the app runs `set local role commerce_app`, so **the user in `DATABASE_URL` must be a member of that role**:

```sql
-- once per database, as the owner or a superuser, after the first migration
grant commerce_app to <db user>;
```

Without the grant, every seller request fails with `permission denied to set role`. The app user should own the tables (or at least not be subject to RLS) for the `withSystem` paths: cart, checkout, webhooks, the sweep.

Run migrations as a release step, never at boot: `node dist/db/migrate.js` in the image, or `pnpm db:migrate`.

## 2. Docker (SaaS, or jual putus with steady traffic)

Build once and run the same image twice:

```bash
docker build --secret id=gitlab_npm_token,env=GITLAB_NPM_TOKEN \
  --build-arg GITLAB_PACKAGE_GROUP_ID=... -t commerce-api .

docker run --rm --env-file .env commerce-api node dist/db/migrate.js   # release step
docker run -d --env-file .env -p 8080:8080 commerce-api                # API
docker run -d --env-file .env commerce-api node dist/jobs/worker.js    # worker
```

- Run **one** worker per database. More are safe, because the outbox drain uses `FOR UPDATE SKIP LOCKED` and the sweep locks each order, but they add nothing.
- The worker needs the same env as the API, including `SMTP_URL` in production.
- Block the containers' egress to private ranges and cloud metadata (169.254.169.254). The API refuses internal revalidate URLs by address, but a public name can still resolve to a private IP.
- SaaS shop hosts: set `PLATFORM_HOST_SUFFIX` (e.g. `.monexa.shop`). A shop's own domain goes in `shops.domain` (back-office settings).
- SaaS shop hosts on Vercel: each `<slug><suffix>` must be registered on the storefront's Vercel project, or it does not open at all (no certificate; Vercel issues no wildcard while the DNS is elsewhere). Set `VERCEL_DOMAINS_TOKEN` (Vercel → Account Settings → Tokens, scoped to the team, with an expiry you track), `VERCEL_STOREFRONT_PROJECT` (project id or name) and `VERCEL_TEAM_ID`, and every new shop is registered when it is created; a failure is retried through the outbox (`shop.domain_needed`). Without them, or for a shop created before they were set or with `pnpm shop:create`, run `vercel domains add <slug><suffix> <project>`. Hobby allows 50 domains per project.
- Deleting a shop: operators can delete a shop from the admin while it has no order or platform invoice (otherwise deactivate it). Its custom domain must still be removed from the storefront's Vercel project by hand. The registered address `<slug><suffix>` also stays there and counts toward the domain limit; that is accepted.
- SaaS mall: set `MALL_CLIENT_SECRETS` to one secret of at least 32 characters (`openssl rand -base64 36`) and give the same value to the mall frontend's server, never to a browser. Its orders are mall orders and pay the shop's mall fee. To rotate, set `old,new`, deploy the mall with `new`, then drop `old`.
- SaaS billing (Omza): `PLATFORM_PAYMENT_PROVIDER` picks MN's own gateway account. For `xendit` (default), set `PLATFORM_XENDIT_SECRET_KEY` and `PLATFORM_XENDIT_CALLBACK_TOKEN`, and in that account's Callbacks → "Invoices paid" enter `<PUBLIC_API_URL>/v1/platform/billing/webhook/xendit`. For `midtrans`, set `PLATFORM_MIDTRANS_SERVER_KEY` and `PLATFORM_MIDTRANS_SIGNATURE_KEY` (Settings → Access Keys → Signature Secret Key: Midtrans signs notifications with it since 2026-10-28), and in Midtrans → Settings → Payment → Notification URL enter `<PUBLIC_API_URL>/v1/platform/billing/webhook/midtrans`. A Midtrans link lives 7 days at most: issue the invoice again for a fresh link. The worker runs the billing job (monthly drafts by each shop's local calendar, then the overdue rules: 7 days past due → `past_due` and off the mall, 30 days → shop `suspended`) at most once per `BILLING_INTERVAL_MS`. It is idempotent, so restarts are safe. Operators review drafts and issue them; `GET /v1/platform/billing/attention` lists ended trials and overdue invoices. A new shop starts in `setup`: `POST /v1/platform/shops/:id/setup-invoice` drafts its setup bill (kind `upfront`, never touched by the overdue rules), and `POST /v1/platform/shops/:id/open` starts the free month once it is paid.
- Staff screen (both shapes): **Pengaturan → Staf** manages a shop's people through monexa-auth. There, allow this API's client the `client_credentials` grant, which opens every service scope (`members:manage` and `members:limit` included; there is no setting per scope), add `shop.staff:manage` to the app's permission catalog, and give it to the owner role. Until then the routes answer 403 (permission) or 503 (scope).
- monexa-auth must grant `shop.billing:view` to seller owners and `platform.billing:manage` to MN operators; without them the billing routes answer 403.
- monexa-auth must add `platform.plan:manage` to the app's permission catalog and grant it to MN operators who may change plan prices and limits; without it the plan editing routes answer 403.
- SaaS staff limits: monexa-auth enforces how many people may use a shop (the plan's `max_staff`, owner included); this API tells it the number. Switch it on in this order:
  1. Deploy monexa-auth with the member-limit routes (its migrations 0007 and 0008).
  2. There, allow this API's client the `client_credentials` grant.
  3. Set `AUTH_STAFF_LIMITS=on` for the API **and** the worker. The next billing run queues every existing shop; after that, each plan change sends its own, and every shop is sent again about once a day.
  4. Check one shop in monexa-auth: `GET /api/service/orgs/<shop id>/member-limit` must show its plan's number. A wrong `AUTH_ADMIN_BASE_URL` or an old monexa-auth answers 404, which this API reads as "unknown organization" and only logs.

  A shop already over its limit keeps its people and cannot add or restore more. Setting it back to `off` stops the updates but leaves the last limits in monexa-auth; clear them there with `PUT …/member-limit` `{ "max_members": null }`.

## 3. Vercel (jual putus only)

- Create the shop first with `pnpm shop:create --org <org-uuid> --slug <slug> --name "<name>"`, then set `SINGLE_SHOP_ID` to the shop id it prints (the id is generated; the org id is not the shop id).
- `vercel.json` declares the [Vercel Schedules](https://vercel.com/docs/schedules). Vercel sends `CRON_SECRET` as the bearer itself, so changing the secret needs a redeploy and nothing else.
  - `tick`, every 15 minutes: sweep (ship deadlines, expiries, reminders), then outbox (refunds, mail), then couriers whose webhook got lost. On Hobby a run may start up to 15 minutes late, so allow about half an hour. 15 minutes is the most often a Hobby plan allows.
  - `billing` (00:10 WIB), `shop-access` and `ads` (00:20 WIB), once a day.
  - Mail does not wait for the schedule: after every write request, `api/index.ts` drains the outbox once the response is out. The schedule picks up what failed.
  - `.github/workflows/hourly-jobs.yaml` calls sweep and outbox too, as a spare. GitHub often starts it hours late, so nothing may depend on it.
  - Check the runs with `vercel schedules executions list tick --since 1d`.
  - Stock stays correct either way, because expired reservations stop counting at checkout.
- Point `DATABASE_URL` at a pooler and keep `DB_POOL_MAX` at 1–3. Set `MIGRATION_DATABASE_URL` to a direct connection.
- Migrations run in the production build only (`scripts/vercel-build.sh`).
  - They run **before** the new deployment is promoted, so the old one briefly serves against the new schema. Migration `0014` (Akun Omza) drops `otp_codes.email`: buyer sign-in on the old deployment fails until the new one is live, typically a minute or two. Deploy it at a quiet hour.
  - Migration `0063` (agreed prices) makes every new subscription carry its prices: until the new deployment is live, creating a shop and starting a plan on the old one fail. Do neither while it deploys. Rolling the app back after `0063` leaves both failing until it is rolled forward again. The old build also bills the plan's list price, so after a price edit it would redraft current shops at the new price: issue no invoices until rolled forward.
  - Migration `0066` (setup first): **once a `setup` subscription or an `upfront` invoice exists, never go back to the version before this release.** No Vercel instant rollback past it: fix forward. The older build does not know either value, so:
    - its response schemas answer 500 on `upfront` in the invoice lists and in the platform report;
    - a shop in setup reads as having no plan;
    - a plan change writes `setup_billed_upfront = false` and drops who opened the shop, so setup that was billed up front can be billed again on a monthly invoice, also after rolling forward.

## 4. Environment

All template variables (auth, S3, rate limits) are documented in the README. The commerce variables are:

| Variable                                                              | Required           | Purpose                                                                                                                                                                     |
| --------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CRON_SECRET`                                                         | yes (≥ 16 chars)   | Bearer for `/internal/cron/*`                                                                                                                                               |
| `WORKER_INTERVAL_MS`                                                  | no (5000)          | Docker worker loop                                                                                                                                                          |
| `BILLING_INTERVAL_MS`                                                 | no (3600000)       | Docker worker: the billing job (drafts + overdue rules) runs at most this often                                                                                             |
| `SMTP_URL`                                                            | yes in production  | OTP and order mail                                                                                                                                                          |
| `MAIL_FROM`                                                           | no                 | Sender, e.g. `Toko Contoh <no-reply@contoh.id>`                                                                                                                             |
| `PLATFORM_ALERT_EMAIL`                                                | no                 | Where operator alerts go (a shop was frozen). Unset: they are only logged                                                                                                   |
| `SINGLE_SHOP_ID`                                                      | jual putus         | Pins the Store API to this shop and disables creating shops                                                                                                                 |
| `PLATFORM_HOST_SUFFIX`                                                | SaaS               | `<slug><suffix>` → shop                                                                                                                                                     |
| `VERCEL_DOMAINS_TOKEN`, `VERCEL_STOREFRONT_PROJECT`, `VERCEL_TEAM_ID` | SaaS on Vercel     | Registers new shops' hosts on the storefront project; unset → by hand                                                                                                       |
| `MALL_CLIENT_SECRETS`                                                 | SaaS               | Secret(s) the mall server sends as `x-mall-client`; unset → no `/store/v1/mall/*` routes                                                                                    |
| `PLATFORM_XENDIT_SECRET_KEY`                                          | SaaS               | MN's own Xendit secret key for Omza invoices; set with the callback token or not at all. Unset → drafts only, issuing answers 503                                           |
| `PLATFORM_XENDIT_CALLBACK_TOKEN`                                      | SaaS               | Callback token of that same Xendit account (verifies `/v1/platform/billing/webhook/xendit`)                                                                                 |
| `PLATFORM_PAYMENT_PROVIDER`                                           | SaaS               | `xendit` (default) or `midtrans`: which of MN's accounts takes Omza invoices                                                                                                |
| `PLATFORM_MIDTRANS_SERVER_KEY`                                        | SaaS               | MN's own Midtrans server key (`SB-` = sandbox), when the provider is `midtrans`; signs `/v1/platform/billing/webhook/midtrans`                                              |
| `PLATFORM_MIDTRANS_SIGNATURE_KEY`                                     | SaaS               | Signature Secret Key of that Midtrans account; verifies `/v1/platform/billing/webhook/midtrans` (unset → the server key, Midtrans' rule before 2026-10-28)                  |
| `MIDTRANS_BASE_URL`                                                   | e2e only           | One origin for Midtrans Snap and Core API, for a local fake                                                                                                                 |
| `OTP_TTL_SECONDS`                                                     | no (300)           | Buyer login code lifetime                                                                                                                                                   |
| `BUYER_SESSION_DAYS`                                                  | no (30)            | Buyer session length                                                                                                                                                        |
| `WHATSAPP_SENDER`                                                     | no                 | WhatsApp sign-in codes. Leave **unset** in production until a WhatsApp provider ships (phone sign-in answers 503); `console` logs codes and is refused in production        |
| `MEDIA_BASE_URL`                                                      | recommended        | Public base for product images: a CDN or public bucket URL, or `<this API>/media` for a private bucket (each image then redirects to a 1-hour signed read)                  |
| `PAYMENT_CREDENTIALS_KEY`                                             | for online payment | Base64, 32 bytes. Seals shops' gateway keys. Keep it in the secret store; changing it means every shop reconnects its gateway                                               |
| `PUBLIC_API_URL`                                                      | for online payment | Public origin of this API (`https://api.example.id`), for the webhook URL sellers paste into Xendit or Midtrans                                                             |
| `AUTH_STAFF_LIMITS`                                                   | no (`off`)         | `on`: send each shop's staff limit to monexa-auth (section 2). Ignored with `SINGLE_SHOP_ID`                                                                                |
| `PUBLIC_ANNUAL_PRICES`                                                | no (`off`)         | `on`: `GET /v1/public/plans` returns yearly prices. Keep `off` until yearly billing is live                                                                                 |
| `AUTH_ADMIN_BASE_URL`                                                 | no                 | Origin of monexa-auth's service API; unset → the issuer's origin                                                                                                            |
| `META_APP_ID`                                                         | for Meta ad spend  | Meta app id (Iklan → Biaya & ROAS). Set together with `META_APP_SECRET`; needs `ADMIN_BASE_URL` and `PUBLIC_API_URL`                                                        |
| `META_APP_SECRET`                                                     | for Meta ad spend  | Meta app secret. Also signs the OAuth state. Keep it in the secret store                                                                                                    |
| `ADMIN_BASE_URL`                                                      | for Meta ad spend  | Seller admin origin (`https://admin.example.id`); Meta sign-in returns to `<ADMIN_BASE_URL>/iklan`. Not the same as `AUTH_ADMIN_BASE_URL`                                   |
| `META_ADS_SHOP_IDS`                                                   | no (nobody)        | Rollout gate: comma-separated shop ids that may connect Meta, or `*` for every shop with `ads_report`. Others see "Biaya & ROAS: segera"                                    |
| `META_GRAPH_BASE_URL`                                                 | no                 | Overrides `https://graph.facebook.com/v26.0` (tests and fakes only)                                                                                                         |
| `TRUST_PROXY`                                                         | behind a proxy     | `true` only behind a proxy you control that overwrites `X-Forwarded-For`; otherwise a client can choose its own rate-limit bucket. Checkout is limited per cart, not per IP |

## 5. After the first deploy

1. Create the shop: `pnpm shop:create ...` (operator users can also use `POST /v1/platform/shops`).
2. In the back-office settings, set the bank transfer details, the flat shipping cost, the order expiry, and the storefront revalidation URL and secret.
3. Online payment (optional, per shop): in "Pembayaran online", the seller picks Xendit or Midtrans. Xendit: paste the secret API key and callback verification token, then copy the shown webhook URL into Xendit → Settings → Callbacks → "Invoices paid". Midtrans: paste the server key (`SB-…` for sandbox) and the Signature Secret Key (Settings → Access Keys; Midtrans signs notifications with it since 2026-10-28), then copy the webhook URL into Midtrans → Settings → Payment → Notification URL. The Client Key is optional: with it, buyers pay in a Snap popup on the storefront instead of Midtrans' own page. "Webhook terakhir diterima" fills in once the gateway's test notification arrives. Midtrans notifications carry no fee, so Midtrans orders post no gateway fee entry.
4. Sandbox shop (mode uji), to try payments and couriers with no real money: an operator turns it on in admin (Toko → detail → "Mode uji", or `PUT /v1/platform/shops/:id/sandbox` `{"sandbox": true}`). Such a shop takes only sandbox keys (Midtrans `SB-…`, Xendit `xnd_development_…`, Biteship `biteship_test.…`), offers no bank transfer or COD, shows a banner on every storefront page, and is left out of the mall, reports and billing. Any other shop refuses those keys, and an account connected earlier with one stops serving checkout (manual transfer instead). Turning the mode off or on deletes no account. On a development server `SHIPPING_SANDBOX_CHECKOUT` still lets a normal shop use a Biteship test key.
5. Ads report (Iklan, Tumbuh and up): no new env. The migration sets the `ads_report` plan limit (`true` for every plan except Mulai). For orders to carry an ad, the seller pastes this into the ad's URL parameters in Meta Ads Manager (the admin **Iklan** page shows it with a copy button): `utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&ad_id={{ad.id}}&campaign_id={{campaign.id}}`. The storefront keeps the last ad click for 7 days in the `omza_ad` cookie and own-store checkouts save it on the order (not sandbox, demo or mall orders). Spend and ROAS need the Meta connection below.
6. Meta ad spend (Iklan → Biaya & ROAS):
   - MN creates one Meta app in MN's Business Portfolio (type Business, with Facebook Login for Business and the Marketing API). Under Facebook Login → Settings → Valid OAuth Redirect URIs enter `<PUBLIC_API_URL>/v1/ads/meta/callback`. Set `META_APP_ID`, `META_APP_SECRET`, `ADMIN_BASE_URL` and `META_ADS_SHOP_IDS` (start with MN's own shop ids) on Production. `PAYMENT_CREDENTIALS_KEY` must be set: it seals the seller's Meta token.
   - While the app is in development mode only people with a role on the app can connect, which is enough to test and to record the App Review video on an allowlisted MN shop. Then: Business Verification, Access Verification, and App Review for `ads_read` Advanced Access. After approval set `META_ADS_SHOP_IDS=*` (no deploy).
   - The seller clicks **Hubungkan Meta** on Iklan, approves at Meta, lands back on `/iklan` (the signed-in admin finishes the link), and picks one ad account. Only IDR accounts get spend. The first sync (90 days) runs through the outbox, so it needs the per-minute outbox drain; afterwards `/internal/cron/ads` refetches the last 28 days daily. Meta tokens last about 60 days; the page then asks for **Hubungkan ulang** and keeps the last cost.
7. Smoke test: `GET /health`, `GET /ready`, `GET /store/v1/products?shop=<slug>`.

## 6. Multi-shop orgs and per-shop access

One monexa-auth org can own many shops. The rule is always on (there is no flag):

- A member holds only the shops granted to them (`shop_access`). Any other shop, also one of the same org, answers 403.
- A member marked org-wide (`org_wide_members`, partner staff) may use every shop of the org.
- **Pemilik Toko is never org-wide.** The staff screen refuses the combination. The role can also be given in auth admin, so the daily cron `GET /internal/cron/shop-access` takes org-wide access from any owner. They keep their granted shops; with none, they get the org's shop if it has just one, and otherwise no shop.
- A member with no access has no shop ("Belum ada toko untuk akun ini") until an org-wide manager grants one on the staff screen, or an operator adds them on the shop's **Pemilik** card.
- A `SINGLE_SHOP_ID` deployment has one shop, so every org member works in it and none of this applies.

**Going live with this version** (replaces `SHOP_ACCESS_ENFORCED`; remove that variable from the environment):

1. Before the deploy, on each client shop's detail press **Tambah pemilik** with the owner's email. This narrows them to that shop. An owner of several shops needs Multi-channel on every one of them.
2. Deploy, then run the cron once: Vercel → **Settings → Cron Jobs** → **Run** on `/internal/cron/shop-access`. Until it has run, an owner still marked org-wide keeps every shop.
3. Read the function log `shop access tidy`: `narrowed` lists the owners changed; each one in `withoutShop` still needs **Tambah pemilik** on their shop.

**First partner staff of a new org:** only an org-wide member can make another one, so add the first by SQL: `insert into org_wide_members (org_id, user_id, created_by) values ('<org>', '<user>', 'ops');`.

Deploy order for changes across apps: monexa-auth → commerce-api → commerce-admin. Roll back commerce-admin together with commerce-api.

## 7. Business prerequisites (start early, outside engineering)

These have lead time, so the business side should start them before the projects that need them:

- **Payment and shipping accounts** (project 2): merchant onboarding with Midtrans or Xendit, and Biteship or RajaOngkir. Until then, payment is manual transfer confirmed by the seller, and shipping is the shop's flat rate.
- **Marketplace partner registration** (project 5): Shopee Open Platform and TikTok Shop Partner (ISV) both go through review. TikTok Shop also covers Tokopedia.
- **Payment regulation** (project 4B): check the Indonesian rules on a platform holding buyer funds before choosing the single-checkout payment flow.
