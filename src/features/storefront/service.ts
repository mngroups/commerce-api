import {
  configMediaKeys,
  defaultStorefrontConfig,
  hasShopInfo,
  STOREFRONT_PRESETS,
  type StorefrontConfig,
  type StorefrontView,
  sectionCategoryIds,
  sectionProductIds,
  shopInfoSchema,
  storefrontConfigSchema,
} from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { type PlanLimits, type ShopRow, shops } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { signPreviewToken, verifyPreviewToken } from "../../lib/preview-token.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { GatewayRegistry } from "../../ports/payment.js";
import { activeAccount, servingPaymentAccount } from "../payments/accounts.js";
import { hasFeature, limitsFor } from "../plans/service.js";
import { TRIAL_CHANNELS } from "../protection/rules.js";
import { inTrial } from "../protection/trial.js";
import { hasCurrentConsent } from "../shop-consents/service.js";
import { storefrontRepository as repo } from "./repository.js";
import type { PreviewToken, StorefrontSellerView } from "./schema.js";
import { allowedPresets, type ThemesInUse, themeFor, themesOf, usable } from "./themes.js";

export const MESSAGES_STOREFRONT = {
  presetLocked: (plan?: string) =>
    `Tema ini tidak termasuk paket Anda${plan ? `. Tersedia di paket ${plan}` : ""}`,
  themeUnavailable: "Tema ini tidak tersedia untuk toko ini",
  badReference: "Produk atau kategori yang dipilih tidak ditemukan di toko ini",
  nothingToPublish: "Belum ada draf untuk diterbitkan",
  shopNotFound: "Toko tidak ditemukan",
  previewOff: "Pratinjau belum dikonfigurasi",
} as const;

/** The hero title holds 80 characters; shop names hold 120. */
const HERO_TITLE_MAX = 80;

/** The default config for a shop name of any allowed length. */
export const defaultFor = (shopName: string): StorefrontConfig =>
  defaultStorefrontConfig(shopName.trim().slice(0, HERO_TITLE_MAX).trim() || "Toko");

/**
 * A stored config as it may be served: one that no longer fits the schema (a tightened
 * schema, a hand-edited row) reads as `null`, so callers fall back instead of answering 500.
 */
export function readable(raw: unknown): StorefrontConfig | null {
  const parsed = storefrontConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

type StoredConfig = Awaited<ReturnType<typeof repo.find>>;

const themesInUse = (row: StoredConfig): ThemesInUse => ({
  published: readable(row?.published)?.theme.preset ?? null,
  draft: readable(row?.draft)?.theme.preset ?? null,
});

export type StorefrontOptions = {
  singleShopId?: string;
  previewSecret?: string;
  /** `.omza.mngroup.id`: a shop without its own domain lives at `<slug><suffix>`. */
  hostSuffix?: string;
  mediaBaseUrl?: string;
  /**
   * Asks the storefront to drop its cached config right after a publish, so the seller who
   * opens the store at once sees it. Best effort: the outbox event delivers it anyway.
   */
  revalidateNow?: (shopId: string) => Promise<void>;
  log?: { warn(obj: object, msg: string): void };
  /**
   * To name only a gateway that would take the order: one whose key fits the shop's mode.
   * Without it, the active account is named as is.
   */
  payments?: { gateways: GatewayRegistry; box: SecretBox | null };
};

const NO_MARKETING = {
  ga4_id: null,
  meta_pixel_id: null,
  tiktok_pixel_id: null,
  google_site_verification: null,
  bing_site_verification: null,
};

/** The ids the storefront loads; none for sandbox, demo and preview, which send no events. */
function marketingFor(shop: ShopRow, preview: boolean) {
  if (preview || shop.isSandbox || shop.isDemo) return NO_MARKETING;
  const m = shop.marketing ?? {};
  return {
    ga4_id: m.ga4_id ?? null,
    meta_pixel_id: m.meta_pixel_id ?? null,
    tiktok_pixel_id: m.tiktok_pixel_id ?? null,
    google_site_verification: m.google_site_verification ?? null,
    bing_site_verification: m.bing_site_verification ?? null,
  };
}

export function createStorefrontService(db: Db, opts: StorefrontOptions) {
  const singleShop = Boolean(opts.singleShopId);
  const base = opts.mediaBaseUrl?.replace(/\/+$/, "");
  const mediaUrl = (key: string) => (base ? `${base}/${key}` : key);

  /** `shops` is the tenant table (no RLS); read inside the caller's transaction. */
  async function shopOf(tx: Db, shopId: string) {
    const [shop] = await tx
      .select({ name: shops.name, isDemo: shops.isDemo })
      .from(shops)
      .where(eq(shops.id, shopId));
    if (!shop) throw new AppError(404, MESSAGES_STOREFRONT.shopNotFound);
    return shop;
  }

  /** The seller's store info: only with `ai_visibility` and something filled in. */
  async function shopInfoFor(tx: Db, shop: ShopRow) {
    const parsed = shopInfoSchema.safeParse(shop.shopInfo ?? {});
    if (!parsed.success || !hasShopInfo(parsed.data)) return null;
    return (await hasFeature(tx, shop.id, "ai_visibility", { singleShop })) ? parsed.data : null;
  }

  async function limitsOf(tx: Db, shopId: string): Promise<PlanLimits | null> {
    return (await limitsFor(tx, shopId, { singleShop }))?.limits ?? null;
  }

  /**
   * Plan and ownership checks, run on save and again on publish. A theme outside the plan may
   * still be saved while it is in use, but only the one already live may be published.
   */
  async function assertAllowed(
    tx: Db,
    shopId: string,
    config: StorefrontConfig,
    p: { row: StoredConfig; publishing: boolean }
  ) {
    const { preset } = config.theme;
    const inUse = themesInUse(p.row);
    const theme = (await themesOf(tx, shopId, await limitsOf(tx, shopId), inUse)).find(
      (t) => t.id === preset
    );
    if (!theme) throw new AppError(403, MESSAGES_STOREFRONT.themeUnavailable);
    if (theme.locked || (p.publishing && theme.outside_plan && preset !== inUse.published)) {
      throw new AppError(403, MESSAGES_STOREFRONT.presetLocked(theme.unlocked_by ?? undefined));
    }
    const productIds = sectionProductIds(config);
    const categoryIds = sectionCategoryIds(config);
    if (
      (await repo.countOwnedProducts(tx, shopId, productIds)) !== productIds.length ||
      (await repo.countOwnedCategories(tx, shopId, categoryIds)) !== categoryIds.length
    ) {
      throw new AppError(422, MESSAGES_STOREFRONT.badReference);
    }
  }

  async function view(tx: Db, shopId: string): Promise<StorefrontSellerView> {
    const shop = await shopOf(tx, shopId);
    const row = await repo.find(tx, shopId);
    const limits = await limitsOf(tx, shopId);
    return {
      draft: readable(row?.draft) ?? defaultFor(shop.name),
      published: readable(row?.published),
      published_at: row?.publishedAt?.toISOString() ?? null,
      allowed_presets: [...allowedPresets(limits)],
      all_presets: [...STOREFRONT_PRESETS],
      themes: await themesOf(tx, shopId, limits, themesInUse(row)),
      custom_domain_allowed: limits ? limits.custom_domain : true,
      is_demo: shop.isDemo,
    };
  }

  return {
    previewToken(caller: ShopCaller, now = new Date()): PreviewToken {
      if (!opts.previewSecret) throw new AppError(503, MESSAGES_STOREFRONT.previewOff);
      const ttl = 900;
      return {
        token: signPreviewToken(opts.previewSecret, caller.shopId, now, ttl),
        expires_at: new Date(now.getTime() + ttl * 1000).toISOString(),
      };
    },

    /**
     * What a storefront renders for an already-resolved shop: the published config (or the
     * default), or the draft when `previewToken` verifies for this very shop. A token that
     * carries a theme shows the published config in that theme instead.
     */
    storeView(shopId: string, previewToken?: string, now = new Date()): Promise<StorefrontView> {
      const verified =
        previewToken && opts.previewSecret
          ? verifyPreviewToken(opts.previewSecret, previewToken, now)
          : null;
      const preview = verified?.shopId === shopId;
      const trying = preview && verified.theme !== undefined;
      // A manifest the schema has outgrown since: the published look, never the seller's draft.
      const tried = trying ? usable(verified.theme) : null;
      // system: a public Store API read for a shop resolved from its host.
      return withSystem(db, async (tx) => {
        const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId));
        if (!shop) throw new AppError(404, MESSAGES_STOREFRONT.shopNotFound);
        const row = await repo.find(tx, shopId);
        const stored =
          readable(preview && !trying ? row?.draft : row?.published) ?? defaultFor(shop.name);
        const config = tried ? { ...stored, theme: { ...stored.theme, preset: tried.id } } : stored;
        const gateway = opts.payments
          ? (await servingPaymentAccount(tx, shop, opts.payments.gateways, opts.payments.box))
              ?.account
          : await activeAccount(tx, shopId);
        const trial = inTrial(shop);
        // No consent, no online payment: a trial shop is then COD only.
        const consented = !trial || (await hasCurrentConsent(tx, shopId));
        return {
          shop: {
            id: shop.id,
            name: shop.name,
            slug: shop.slug,
            canonical_host: shop.domain ?? `${shop.slug}${opts.hostSuffix ?? ""}`,
            is_demo: shop.isDemo,
            is_sandbox: shop.isSandbox,
            marketing: marketingFor(shop, preview),
            orders_frozen: shop.ordersFrozenAt !== null,
          },
          config,
          theme: tried ?? (await themeFor(tx, config.theme.preset)),
          media: Object.fromEntries(configMediaKeys(config).map((k) => [k, mediaUrl(k)])),
          payment_methods: [
            // A sandbox shop takes no real money, so never a bank transfer; a trial shop
            // only takes refundable gateway payments.
            ...(shop.bankTransfer && !shop.isSandbox && !trial ? ["manual_transfer"] : []),
            ...(gateway && consented ? [gateway.provider] : []),
          ],
          payment_channels:
            trial && gateway && consented
              ? TRIAL_CHANNELS[gateway.provider as keyof typeof TRIAL_CHANNELS]
              : null,
          preview,
          shop_info: await shopInfoFor(tx, shop),
        };
      });
    },

    get(caller: ShopCaller): Promise<StorefrontSellerView> {
      return withShop(db, caller.shopId, (tx) => view(tx, caller.shopId));
    },

    saveDraft(
      caller: ShopCaller,
      config: StorefrontConfig,
      actor: string
    ): Promise<StorefrontSellerView> {
      return withShop(db, caller.shopId, async (tx) => {
        const row = await repo.find(tx, caller.shopId);
        await assertAllowed(tx, caller.shopId, config, { row, publishing: false });
        await repo.upsertDraft(tx, caller.shopId, config, actor);
        return view(tx, caller.shopId);
      });
    },

    async publish(caller: ShopCaller, actor: string): Promise<StorefrontSellerView> {
      const published = await withShop(db, caller.shopId, async (tx) => {
        const row = await repo.find(tx, caller.shopId);
        if (!row) throw new AppError(409, MESSAGES_STOREFRONT.nothingToPublish);
        await assertAllowed(tx, caller.shopId, row.draft, { row, publishing: true });
        await repo.publish(tx, caller.shopId, actor, new Date());
        await enqueue(tx, {
          shopId: caller.shopId,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return view(tx, caller.shopId);
      });
      // After the commit, never inside it: the storefront reads the new published config.
      await opts.revalidateNow?.(caller.shopId).catch((err) => {
        opts.log?.warn(
          { err, shopId: caller.shopId },
          "storefront revalidate after publish failed"
        );
      });
      return published;
    },
  };
}

export type StorefrontService = ReturnType<typeof createStorefrontService>;
