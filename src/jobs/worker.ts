// Docker worker: sweeps expired orders and drains the outbox every WORKER_INTERVAL_MS;
// runs the billing job (drafts + overdue rules) at most once per BILLING_INTERVAL_MS, syncs Meta ad spend
// once a day, and asks
// about quiet couriers every 15 minutes.
// Run next to the API (same image): `node dist/jobs/worker.js`.
import { setTimeout as sleep } from "node:timers/promises";
import { createMetaMarketing } from "../adapters/ads/meta-marketing.js";
import { gatewaysFromEnv } from "../adapters/payment/registry.js";
import { createBiteship } from "../adapters/shipping/biteship.js";
import { createDb } from "../db/client.js";
import { loadEnv } from "../env.js";
import { createBookingService } from "../features/shipping/booking.js";
import { authServiceFromEnv, syncsStaffLimits } from "../integrations/auth-service.js";
import { storefrontDomainsFromEnv } from "../integrations/vercel-domains.js";
import { createSecretBox } from "../lib/secret-box.js";
import { createJobs, notifierFromEnv, shouldRun } from "./runner.js";

const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 2);
const line = (level: string) => (obj: object, msg: string) =>
  console.error(
    JSON.stringify({ level, msg, ...obj, err: String((obj as { err?: unknown }).err ?? "") })
  );
const log = { warn: line("warn"), error: line("error") };
const box = env.PAYMENT_CREDENTIALS_KEY ? createSecretBox(env.PAYMENT_CREDENTIALS_KEY) : null;
const couriers = createBookingService(db, {
  aggregator: createBiteship({ baseUrl: env.BITESHIP_BASE_URL }),
  box,
  sandboxCheckout: env.SHIPPING_SANDBOX_CHECKOUT,
  log,
});
const jobs = createJobs({
  db,
  notifier: notifierFromEnv(env),
  log,
  couriers,
  mediaBaseUrl: env.MEDIA_BASE_URL,
  storefront: { url: env.STOREFRONT_REVALIDATE_URL, secret: env.STOREFRONT_REVALIDATE_SECRET },
  auth: syncsStaffLimits(env) ? authServiceFromEnv(env) : undefined,
  box,
  hostSuffix: env.PLATFORM_HOST_SUFFIX,
  indexnowKey: env.INDEXNOW_KEY,
  alertEmail: env.PLATFORM_ALERT_EMAIL,
  gateways: gatewaysFromEnv(env),
  domains: storefrontDomainsFromEnv(env),
  metaAds: {
    meta:
      env.META_APP_ID && env.META_APP_SECRET
        ? createMetaMarketing({
            appId: env.META_APP_ID,
            appSecret: env.META_APP_SECRET,
            baseUrl: env.META_GRAPH_BASE_URL,
          })
        : null,
    env,
    singleShopId: env.SINGLE_SHOP_ID,
  },
});
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
/** The job itself picks only parcels that have been quiet for long enough. */
const SHIPMENTS_INTERVAL_MS = 15 * 60_000;
let lastBilling: number | null = null;
/** Meta spend is read once a day. */
const ADS_INTERVAL_MS = 24 * 60 * 60_000;
let lastShipments: number | null = null;
let lastAds: number | null = null;

while (!stop.signal.aborted) {
  try {
    const expired = await jobs.sweep();
    const delivered = await jobs.outbox();
    let billed = 0;
    if (shouldRun(lastBilling, Date.now(), env.BILLING_INTERVAL_MS)) {
      lastBilling = Date.now();
      billed = await jobs.billing();
    }
    let couriersChecked = 0;
    if (shouldRun(lastShipments, Date.now(), SHIPMENTS_INTERVAL_MS)) {
      lastShipments = Date.now();
      couriersChecked = await jobs.shipments();
    }
    let adsSynced = 0;
    if (shouldRun(lastAds, Date.now(), ADS_INTERVAL_MS)) {
      lastAds = Date.now();
      adsSynced = await jobs.adsSync();
    }
    if (expired || delivered || billed || couriersChecked || adsSynced)
      console.log(
        JSON.stringify({
          msg: "worker tick",
          expired,
          delivered,
          billed,
          couriersChecked,
          adsSynced,
        })
      );
  } catch (err) {
    console.error(JSON.stringify({ msg: "worker tick failed", error: String(err) }));
  }
  await sleep(env.WORKER_INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => {});
}
await close();
