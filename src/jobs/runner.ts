import type { AdsClients } from "../adapters/ads/conversions.js";
import type { MetaMarketing } from "../adapters/ads/meta-marketing.js";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { expireAddonPurchases } from "../features/addons/expire.js";
import { purgeOldEvents } from "../features/analytics/service.js";
import { buildDrafts } from "../features/billing/build.js";
import { applyOverdue } from "../features/billing/overdue.js";
import { queueDailyStaffLimits } from "../features/plans/staff-limit.js";
import { cancelLateOrders, remindShipDeadlines } from "../features/protection/deadline.js";
import { settleStaleRefunds } from "../features/refunds/service.js";
import { purgeDisconnectedShippingKeys } from "../features/shipping/accounts.js";
import type { BookingService } from "../features/shipping/booking.js";
import { deleteExpiredQuotes } from "../features/shipping/quotes.js";
import { narrowOwners } from "../features/shop-access/owner-tidy.js";
import type { AuthService } from "../integrations/auth-service.js";
import type { StorefrontDomains } from "../integrations/vercel-domains.js";
import type { SecretBox } from "../lib/secret-box.js";
import {
  createChannelSender,
  createConsoleSender,
  createSmtpSender,
  type NotificationSender,
} from "../ports/notifications.js";
import type { GatewayRegistry } from "../ports/payment.js";
import { createHandlers } from "./handlers.js";
import { syncMetaAds } from "./meta-ads-sync.js";
import { drainOutbox } from "./outbox.js";
import { recoverShipments } from "./shipments.js";
import { purgeDisconnectedKeys, remindCod, sweepExpired } from "./sweep.js";

export function notifierFromEnv(
  env: Pick<Env, "SMTP_URL" | "MAIL_FROM"> & Partial<Pick<Env, "WHATSAPP_SENDER">>
): NotificationSender {
  return createChannelSender({
    email: env.SMTP_URL ? createSmtpSender(env.SMTP_URL, env.MAIL_FROM) : createConsoleSender(),
    whatsapp: env.WHATSAPP_SENDER === "console" ? createConsoleSender() : undefined,
  });
}

export type Jobs = {
  sweep(): Promise<number>;
  outbox(): Promise<number>;
  /** Monthly drafts, the overdue rules and the daily staff limits; idempotent, so any cadence is safe. */
  billing(): Promise<number>;
  /** Asks about couriers whose webhook never came. */
  shipments(): Promise<number>;
  /**
   * Takes org-wide access from everyone with the "Pemilik Toko" role (an owner uses only their
   * own shops), wherever the role was given. Returns the owners narrowed.
   */
  shopAccessTidy(): Promise<number>;
  /** Daily Meta ad spend for every connected shop; answers how many shops synced. */
  adsSync(): Promise<number>;
  /** Everything that must happen often, in one scheduled call: see `runTick`. */
  tick(): Promise<number>;
};

/**
 * Sweep, then outbox, then couriers: what the sweep queues (refunds, mails) leaves in the same
 * run. One failing job never blocks the others; the run then fails, so its schedule shows it.
 */
export async function runTick(
  jobs: Pick<Jobs, "sweep" | "outbox" | "shipments">,
  log?: { error(obj: object, msg: string): void }
): Promise<number> {
  let processed = 0;
  const failed: string[] = [];
  for (const job of ["sweep", "outbox", "shipments"] as const) {
    try {
      processed += await jobs[job]();
    } catch (err) {
      failed.push(job);
      log?.error({ err, job }, "scheduled job failed");
    }
  }
  if (failed.length > 0) throw new Error(`Scheduled jobs failed: ${failed.join(", ")}`);
  return processed;
}

/** The worker runs its slow jobs at most once per interval (the first tick always runs them). */
export function shouldRun(last: number | null, now: number, intervalMs: number): boolean {
  return last === null || now - last >= intervalMs;
}

/** The background jobs, shared by the Docker worker and the Vercel cron routes. */
export function createJobs(deps: {
  db: Db;
  notifier: NotificationSender;
  fetch?: typeof fetch;
  log?: {
    info?(obj: object, msg: string): void;
    warn(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
  };
  storefront?: { url?: string; secret?: string };
  couriers: Pick<BookingService, "sync" | "cancelComing">;
  /** Public base of media keys, for shop logos in mails. */
  mediaBaseUrl?: string;
  /** Set where monexa-auth enforces staff limits. */
  auth?: AuthService;
  /** Opens the shops' Conversions API tokens. */
  box?: SecretBox | null;
  /** `PLATFORM_HOST_SUFFIX`, for the storefront URL in server events. */
  hostSuffix?: string;
  ads?: AdsClients;
  /** `INDEXNOW_KEY`; unset = no IndexNow pings. */
  indexnowKey?: string;
  /** `PLATFORM_ALERT_EMAIL`. */
  alertEmail?: string;
  /** Seller gateways, for the `order.refund` job. */
  gateways?: GatewayRegistry;
  /** For `shopAccessTidy`. Unset, or a single-shop deployment = never runs. */
  shopAccess?: {
    auth: Pick<AuthService, "listMembers">;
    singleShopId?: string;
    limitStaff?: boolean;
  };
  /** Registers shop addresses on Vercel; `null` = by hand. */
  domains?: StorefrontDomains | null;
  /** Meta Marketing client (`null` = not set up) and the rollout list. */
  metaAds?: {
    meta: MetaMarketing | null;
    env: { META_ADS_SHOP_IDS: string[] };
    singleShopId?: string;
  };
}): Jobs {
  const handlers = createHandlers({
    db: deps.db,
    notifier: deps.notifier,
    fetch: deps.fetch ?? globalThis.fetch,
    storefront: deps.storefront,
    mediaBaseUrl: deps.mediaBaseUrl,
    auth: deps.auth,
    log: deps.log,
    box: deps.box,
    hostSuffix: deps.hostSuffix,
    ads: deps.ads,
    indexnowKey: deps.indexnowKey,
    alertEmail: deps.alertEmail,
    gateways: deps.gateways,
    domains: deps.domains,
    metaAds: deps.metaAds,
  });
  const jobs: Jobs = {
    tick: () => runTick(jobs, deps.log),
    sweep: async () => {
      const { expiredOrders } = await sweepExpired(deps.db, new Date());
      await remindCod(deps.db, new Date());
      await remindShipDeadlines(deps.db, new Date());
      await cancelLateOrders(deps.db, deps, new Date());
      if (deps.gateways)
        await settleStaleRefunds(
          deps.db,
          { gateways: deps.gateways, box: deps.box ?? null, log: deps.log },
          new Date()
        );
      await purgeDisconnectedKeys(deps.db);
      await purgeDisconnectedShippingKeys(deps.db);
      await deleteExpiredQuotes(deps.db, new Date());
      await purgeOldEvents(deps.db);
      return expiredOrders;
    },
    outbox: async () => (await drainOutbox(deps.db, handlers, undefined, deps.log)).done,
    billing: async () => {
      const now = new Date();
      // Drafting and the overdue rules run independently: one failing never blocks the other.
      let drafts = { created: 0, updated: 0 };
      try {
        drafts = await buildDrafts(deps.db, now, deps.log);
      } catch (err) {
        deps.log?.error({ err }, "billing drafts failed");
      }
      if (deps.auth) {
        try {
          await queueDailyStaffLimits(deps.db, now);
        } catch (err) {
          deps.log?.error({ err }, "queueing staff limits failed");
        }
      }
      let expired = 0;
      try {
        expired = await expireAddonPurchases(deps.db, now, deps.log);
      } catch (err) {
        deps.log?.error({ err }, "add-on expiry failed");
      }
      const overdue = await applyOverdue(deps.db, now);
      return drafts.created + drafts.updated + expired + overdue.pastDue + overdue.suspended;
    },
    shipments: () => recoverShipments(deps.db, deps.couriers.sync, new Date(), deps.log),
    shopAccessTidy: async () => {
      if (!deps.shopAccess || deps.shopAccess.singleShopId) return 0;
      const { narrowed, withoutShop } = await narrowOwners(deps.db, deps.shopAccess);
      deps.log?.info?.({ narrowed, withoutShop }, "shop access tidy");
      return narrowed.length;
    },
    adsSync: () =>
      deps.metaAds
        ? syncMetaAds(
            { db: deps.db, box: deps.box ?? null, log: deps.log, ...deps.metaAds },
            new Date()
          )
        : Promise.resolve(0),
  };
  return jobs;
}
