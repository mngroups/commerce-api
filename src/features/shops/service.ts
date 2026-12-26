import { randomUUID } from "node:crypto";
import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { SalesChannelRow, ShopRow, ShopStatus } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { type AuthService, AuthServiceError } from "../../integrations/auth-service.js";
import type { StorefrontDomains } from "../../integrations/vercel-domains.js";
import { enqueue } from "../../jobs/outbox.js";
import { type RevalidateNow, revalidateAfterCommit } from "../../jobs/revalidate.js";
import { isPublicHttpsUrl } from "../../lib/public-url.js";
import { assertCanUseDomain, startSubscription } from "../plans/service.js";
import { inTrial } from "../protection/trial.js";
import { grantShop, memberAccessIn } from "../shop-access/grants.js";
import { assertMayHoldShop } from "../shop-access/multi-shop.js";
import { OWNER_ROLE_NAME } from "../shop-access/owner-role.js";
import { createShopDeleteService } from "./delete.js";
import { createOwnersService } from "./owners.js";
import type { ShopsRepository } from "./repository.js";
import type {
  Channel,
  CreatedShop,
  CreateShopBody,
  DeletedShop,
  PlatformShop,
  SettingsPatch,
  ShopSettings,
} from "./schema.js";
import { setShopStatus } from "./status.js";

export const MESSAGES_SHOPS = {
  revalidateUrl: "URL revalidasi harus https dan bukan alamat internal",
  duplicate: "Toko sudah terdaftar",
  notFound: "Toko tidak ditemukan",
  singleShop: "Tidak tersedia pada mode satu toko",
  noOwnerRole: "Role Pemilik Toko belum ada di layanan akun",
  authUnavailable: "Layanan akun sedang tidak bisa dihubungi. Coba lagi sebentar.",
  ownerOrgWide: "Orang ini staf dengan akses semua toko. Jadikan pemilik lewat detail toko.",
  ownerFailed: (reason: string) => `Toko dibuat, tetapi pemilik belum bisa ditambahkan: ${reason}`,
} as const;

/** The role in monexa-auth that a client's owner gets: shop permissions only. */

export const toSettings = (row: ShopRow): ShopSettings => ({
  id: row.id,
  org_id: row.orgId,
  slug: row.slug,
  name: row.name,
  domain: row.domain,
  status: row.status,
  suspended_reason: row.suspendedReason,
  suspended_at: row.suspendedAt?.toISOString() ?? null,
  order_expiry_hours: row.orderExpiryHours,
  bank_transfer: row.bankTransfer ?? null,
  flat_shipping_cost: row.flatShippingCost,
  storefront_revalidate_url: row.storefrontRevalidateUrl,
  has_revalidate_secret: Boolean(row.storefrontRevalidateSecret),
  timezone: row.timezone,
  billing_email: row.billingEmail,
  is_sandbox: row.isSandbox,
  in_trial: inTrial(row),
  orders_frozen:
    row.ordersFrozenAt && row.ordersFrozenReason
      ? { at: row.ordersFrozenAt.toISOString(), reason: row.ordersFrozenReason }
      : null,
  created_at: row.createdAt.toISOString(),
});

const toChannel = (row: SalesChannelRow): Channel => ({
  id: row.id,
  type: row.type,
  name: row.name,
  status: row.status,
  stock_buffer: row.stockBuffer,
});

export function createShopsService(
  db: Db,
  repo: ShopsRepository,
  opts: {
    singleShopId?: string;
    allowPrivateRevalidate?: boolean;
    syncStaff?: boolean;
    /** Needed only to add an owner with a new shop. */
    auth?: AuthService;
    /** Registers the new shop's address on Vercel; `null` = by hand. */
    domains?: StorefrontDomains | null;
    revalidateNow?: RevalidateNow;
    log?: { warn(obj: object, msg: string): void };
  }
) {
  async function ownShop(caller: ShopCaller): Promise<ShopRow> {
    // system: `shops` is the tenant table itself; filtered by the caller's own id.
    const row = await withSystem(db, (tx) => repo.findShop(tx, caller.shopId));
    if (!row) throw new AppError(404, MESSAGES_SHOPS.notFound);
    return row;
  }

  async function ownerRole(orgId: string): Promise<string> {
    if (!opts.auth) throw new AppError(503, MESSAGES_SHOPS.authUnavailable);
    let roles: Awaited<ReturnType<AuthService["listRoles"]>>;
    try {
      roles = await opts.auth.listRoles(orgId);
    } catch (err) {
      if (err instanceof AuthServiceError && err.status === 404) {
        throw new AppError(404, err.publicMessage ?? "Organisasi tidak ditemukan");
      }
      throw new AppError(503, MESSAGES_SHOPS.authUnavailable, { cause: err });
    }
    const role = roles.find((r) => r.name === OWNER_ROLE_NAME);
    if (!role) throw new AppError(422, MESSAGES_SHOPS.noOwnerRole);
    return role.id;
  }

  /**
   * Before the shop exists: an owner already in the org must not be org-wide, and a restricted
   * one may only gain this shop when every shop they hold is Multi-channel. A new person passes.
   */
  async function checkOwner(p: {
    orgId: string;
    email: string;
    name: string;
    shopId: string;
    plan: CreateShopBody["plan_code"];
  }): Promise<void> {
    const auth = opts.auth as AuthService;
    let members: Awaited<ReturnType<AuthService["listMembers"]>>;
    try {
      members = await auth.listMembers(p.orgId);
    } catch (err) {
      throw new AppError(503, MESSAGES_SHOPS.authUnavailable, { cause: err });
    }
    const email = p.email.trim().toLowerCase();
    const found = members.find((m) => m.email.toLowerCase() === email);
    if (!found) return;
    const access = (await memberAccessIn(db, p.orgId)).get(found.user_id);
    if (access?.orgWide) throw new AppError(409, MESSAGES_SHOPS.ownerOrgWide);
    await assertMayHoldShop(db, {
      orgId: p.orgId,
      userId: found.user_id,
      name: p.name,
      shopId: p.shopId,
      newPlan: p.plan,
    });
  }

  /** Adds the owner to the org (or finds them there) and grants this shop. */
  async function addOwner(
    shop: ShopRow,
    actor: { id: string },
    owner: { email: string; name: string; roleId: string }
  ): Promise<string | undefined> {
    const auth = opts.auth as AuthService;
    const email = owner.email.trim().toLowerCase();
    try {
      let userId: string;
      let password: string | undefined;
      try {
        const added = await auth.addMember(shop.orgId, actor.id, {
          email,
          name: owner.name,
          role_ids: [owner.roleId],
        });
        userId = added.member.user_id;
        password = added.temporary_password;
      } catch (err) {
        if (!(err instanceof AuthServiceError) || err.reason !== "member_exists") throw err;
        // Already in the org (another shop of the same client): only the grant is missing.
        const members = await auth.listMembers(shop.orgId);
        const found = members.find((m) => m.email.toLowerCase() === email);
        if (!found) throw err;
        userId = found.user_id;
      }
      await grantShop(db, { shopId: shop.id, userId, by: actor.id });
      return password;
    } catch (err) {
      const reason =
        err instanceof AuthServiceError
          ? (err.publicMessage ?? err.message)
          : "layanan akun tidak merespons";
      opts.log?.warn({ shopId: shop.id, err }, "shop created but its owner was not added");
      throw new AppError(502, MESSAGES_SHOPS.ownerFailed(reason), {
        cause: err,
        data: { shop_id: shop.id },
      });
    }
  }

  async function platformView(tx: Db, id: string): Promise<PlatformShop> {
    const row = await repo.findShop(tx, id);
    if (!row) throw new AppError(404, MESSAGES_SHOPS.notFound);
    return {
      ...toSettings(row),
      has_transactions: await repo.hasTransactions(tx, id),
      is_demo: row.isDemo,
    };
  }

  async function anyShop(id: string): Promise<ShopRow> {
    // system: an operator reads any shop; the query names it.
    const row = await withSystem(db, (tx) => repo.findShop(tx, id));
    if (!row) throw new AppError(404, MESSAGES_SHOPS.notFound);
    return row;
  }

  const limitStaff = Boolean(opts.syncStaff);
  const owners = createOwnersService({
    db,
    auth: opts.auth,
    limitStaff,
    ownerRole,
    shop: anyShop,
  });
  const deletion = createShopDeleteService({
    db,
    repo,
    auth: opts.auth,
    limitStaff,
    shop: anyShop,
    revalidateNow: opts.revalidateNow,
    log: opts.log,
    notFound: MESSAGES_SHOPS.notFound,
  });

  return {
    ...owners,
    /**
     * Creates a shop in an existing org. It starts in setup: an operator opens it later. With
     * `owner_email` the owner joins the org (auth) and is granted this shop only. The role is
     * checked before anything is written; the owner is added after the shop commits (never call
     * auth inside a transaction), so if auth fails then the shop stays and the answer is 502
     * naming the shop in `data.shop_id`.
     */
    async create(
      body: CreateShopBody,
      actor: { id: string; name: string },
      /**
       * For seeds and scripts, never from a route: `shopId` fixes the new shop's id, `trial`
       * opens the shop at once instead of starting in setup.
       */
      seed: { shopId?: string; trial?: boolean } = {}
    ): Promise<CreatedShop> {
      if (opts.singleShopId) throw new AppError(403, MESSAGES_SHOPS.singleShop);
      const ownerRoleId = body.owner_email ? await ownerRole(body.org_id) : undefined;
      const shopId = seed.shopId ?? randomUUID();
      if (body.owner_email && body.owner_name) {
        await checkOwner({
          orgId: body.org_id,
          email: body.owner_email,
          name: body.owner_name,
          shopId,
          plan: body.plan_code,
        });
      }
      const host = opts.domains?.hostOf(body.slug);
      // system: platform operator creates a tenant and its default channels.
      const row = await withSystem(db, async (tx) => {
        if (await repo.findClash(tx, body.slug)) {
          throw new AppError(409, MESSAGES_SHOPS.duplicate);
        }
        const shop = await repo.insertShop(tx, {
          id: shopId,
          orgId: body.org_id,
          slug: body.slug,
          name: body.name,
          domain: body.domain,
          timezone: body.timezone,
          billingEmail: body.billing_email,
        });
        await repo.insertDefaultChannels(tx, shop.id);
        // Also queues the org's staff limit: one more shop changes its formula.
        await startSubscription(tx, {
          shopId: shop.id,
          planCode: body.plan_code,
          status: seed.trial ? "trial" : "setup",
          override: null,
          actor: actor.name,
          now: new Date(),
          syncStaff: Boolean(opts.syncStaff),
        });
        if (host) {
          await enqueue(tx, { shopId: shop.id, topic: "shop.domain_needed", payload: { host } });
        }
        return shop;
      });
      // Right away, so the address opens within minutes. The queued event above tries again if
      // this fails, and does no harm if it worked.
      if (host) {
        await opts.domains?.add(host).catch((err: unknown) => {
          opts.log?.warn({ shopId: row.id, host, err }, "shop address not registered yet");
        });
      }
      const settings: CreatedShop = toSettings(row);
      if (body.owner_email && ownerRoleId && body.owner_name) {
        settings.owner_temporary_password = await addOwner(row, actor, {
          email: body.owner_email,
          name: body.owner_name,
          roleId: ownerRoleId,
        });
      }
      return settings;
    },

    async list(q: { page: number; page_size: number; org_id?: string }) {
      // system: platform operators list every tenant.
      const { rows, total } = await withSystem(db, (tx) =>
        repo.list(tx, { offset: (q.page - 1) * q.page_size, limit: q.page_size, orgId: q.org_id })
      );
      return { items: rows.map(toSettings), total };
    },

    async getPlatform(id: string): Promise<PlatformShop> {
      // system: an operator reads any shop; the queries name it.
      return withSystem(db, (tx) => platformView(tx, id));
    },

    /**
     * An operator closes or reopens a shop. A shop closed here is not billed for the closed
     * days; reopening one the overdue rules closed does not close it again for that invoice.
     */
    async setStatus(id: string, status: ShopStatus, actor: { id: string }): Promise<PlatformShop> {
      // system: an operator changes any shop; every query names it.
      const { changed, shop } = await withSystem(db, async (tx) => {
        const changed = await setShopStatus(tx, {
          shopId: id,
          status,
          reason: status === "suspended" ? "operator" : null,
          actorUserId: actor.id,
        });
        return { changed, shop: await platformView(tx, id) };
      });
      if (changed) await revalidateAfterCommit(id, opts);
      return shop;
    },

    /** Deletes a shop without transactions, for good; see `delete.ts`. */
    async deleteShop(id: string, actor: { id: string }, confirmSlug: string): Promise<DeletedShop> {
      if (opts.singleShopId) throw new AppError(403, MESSAGES_SHOPS.singleShop);
      return deletion.deleteShop(id, actor, confirmSlug);
    },

    /**
     * Mode uji on or off. Only the flag changes: a payment or shipping account whose key no
     * longer fits simply stops serving checkout until the seller connects one that does.
     */
    async setSandbox(id: string, sandbox: boolean): Promise<ShopSettings> {
      // system: an operator changes any shop; the query names it.
      const row = await withSystem(db, async (tx) => {
        if (!(await repo.findShop(tx, id))) throw new AppError(404, MESSAGES_SHOPS.notFound);
        const updated = await repo.updateShop(tx, id, { isSandbox: sandbox });
        // The storefront caches the shop view; its banner and payment methods follow the flag.
        await enqueue(tx, {
          shopId: id,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return updated;
      });
      await revalidateAfterCommit(id, opts);
      return toSettings(row);
    },

    async getSettings(caller: ShopCaller): Promise<ShopSettings> {
      return toSettings(await ownShop(caller));
    },

    async updateSettings(caller: ShopCaller, patch: SettingsPatch): Promise<ShopSettings> {
      const url = patch.storefront_revalidate_url;
      if (url && !opts.allowPrivateRevalidate && !isPublicHttpsUrl(url)) {
        throw new AppError(422, MESSAGES_SHOPS.revalidateUrl);
      }
      const current = await ownShop(caller);
      if (patch.domain && patch.domain !== current.domain) {
        await withShop(db, caller.shopId, (tx) =>
          assertCanUseDomain(tx, caller.shopId, { singleShop: Boolean(opts.singleShopId) })
        );
      }
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      const row = await withSystem(db, (tx) =>
        repo.updateShop(tx, caller.shopId, {
          name: patch.name,
          billingEmail: patch.billing_email,
          timezone: patch.timezone,
          domain: patch.domain,
          bankTransfer: patch.bank_transfer,
          orderExpiryHours: patch.order_expiry_hours,
          flatShippingCost: patch.flat_shipping_cost,
          storefrontRevalidateUrl: patch.storefront_revalidate_url,
          storefrontRevalidateSecret: patch.storefront_revalidate_secret,
        })
      );
      return toSettings(row);
    },

    async channels(caller: ShopCaller): Promise<{ items: Channel[] }> {
      const rows = await withShop(db, caller.shopId, (tx) => repo.listChannels(tx));
      return { items: rows.map(toChannel) };
    },
  };
}

export type ShopsService = ReturnType<typeof createShopsService>;
