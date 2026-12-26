import { CHANNEL_TYPES, FREEZE_REASONS } from "@mono/commerce";
import { z } from "zod";
import { PLAN_CODES, SUSPEND_REASONS } from "../../db/schema/index.js";
import { SHOP_TIMEZONES } from "../../lib/local-time.js";

export const SLUG_RE = /^[a-z0-9](?:-?[a-z0-9])*$/;

/** Subdomains of the Omza host that are never a shop. */
export const RESERVED_SLUGS = ["www", "demo", "admin", "api", "mall", "app", "static"] as const;

export const createShopBodySchema = z
  .object({
    /** The monexa-auth org that owns the shop; one org can own many shops. The shop id is generated. */
    org_id: z.uuid(),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(60)
      .regex(SLUG_RE)
      .refine((s) => !(RESERVED_SLUGS as readonly string[]).includes(s), {
        message: "Nama toko ini dicadangkan",
      }),
    name: z.string().trim().min(1).max(120),
    domain: z.string().trim().toLowerCase().max(255).optional(),
    /** The shop's calendar; timestamps are stored in UTC. */
    timezone: z.enum(SHOP_TIMEZONES).default("Asia/Makassar"),
    /** Where MN sends this shop's monthly invoice. */
    billing_email: z.email().max(254).optional(),
    /** Starts a 1-month trial on this plan. */
    plan_code: z.enum(PLAN_CODES).default("mulai"),
    /** The client owner: joins the org and may use only this shop. Needs `owner_name`. */
    owner_email: z.email().max(254).optional(),
    owner_name: z.string().trim().min(1).max(100).optional(),
  })
  .refine((b) => !b.owner_email || Boolean(b.owner_name), {
    message: "Nama pemilik wajib diisi bersama email pemilik",
    path: ["owner_name"],
  });

export const bankTransferSchema = z.object({
  bank: z.string().trim().min(1).max(40),
  account_number: z.string().trim().min(1).max(40),
  account_name: z.string().trim().min(1).max(100),
});

export const settingsPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    domain: z.string().trim().toLowerCase().max(255).nullable(),
    bank_transfer: bankTransferSchema.nullable(),
    order_expiry_hours: z.number().int().min(1).max(168),
    flat_shipping_cost: z.number().int().min(0).max(100_000_000),
    storefront_revalidate_url: z.url().nullable(),
    storefront_revalidate_secret: z.string().min(1).max(200).nullable(),
    billing_email: z.email().max(254).nullable(),
    /** The shop's calendar: dashboard days, order numbers and times shown follow it. */
    timezone: z.enum(SHOP_TIMEZONES),
  })
  .partial();

export const shopSettingsSchema = z.object({
  id: z.string(),
  /** The monexa-auth org that owns the shop. */
  org_id: z.string(),
  slug: z.string(),
  name: z.string(),
  domain: z.string().nullable(),
  status: z.enum(["active", "suspended"]),
  /** Both null while active. */
  suspended_reason: z.enum(SUSPEND_REASONS).nullable(),
  suspended_at: z.string().nullable(),
  order_expiry_hours: z.number(),
  bank_transfer: bankTransferSchema.nullable(),
  flat_shipping_cost: z.number(),
  storefront_revalidate_url: z.string().nullable(),
  /** The secret itself is write-only. */
  has_revalidate_secret: z.boolean(),
  timezone: z.enum(SHOP_TIMEZONES),
  billing_email: z.string().nullable(),
  /** Mode uji: payments and shipping are simulations. Only operators switch it. */
  is_sandbox: z.boolean(),
  /** The trial ("masa awal"): new shops are in it until they graduate. */
  in_trial: z.boolean(),
  /** Set while the shop takes no new orders; null when it is open. */
  orders_frozen: z.object({ at: z.string(), reason: z.enum(FREEZE_REASONS) }).nullable(),
  created_at: z.string(),
});

/** What an operator sees of one shop. */
export const platformShopSchema = shopSettingsSchema.extend({
  /** An order or a platform invoice exists: the shop can be closed but not deleted. */
  has_transactions: z.boolean(),
  /** The showcase shop: it can never be deleted. */
  is_demo: z.boolean(),
});

export const shopStatusBodySchema = z.object({ status: z.enum(["active", "suspended"]) });

export const deleteShopBodySchema = z.object({
  /** The shop's slug, typed by the operator. */
  confirm_slug: z.string(),
});
export const deletedShopSchema = z.object({
  deleted: z.literal(true),
  /** People who held only this shop and so left the org. */
  removed_members: z.number().int(),
  /** The shop's own domain, still to be removed from Vercel by hand. */
  domain: z.string().nullable(),
});

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
});

export const sandboxBodySchema = z.object({ sandbox: z.boolean() });

/** What creating a shop answers: the shop, plus the owner's one-time password for a new account. */
export const createdShopSchema = shopSettingsSchema.extend({
  owner_temporary_password: z.string().optional(),
});

export const shopListQuerySchema = pageQuerySchema.extend({ org_id: z.uuid().optional() });

export const shopListSchema = z.object({ items: z.array(shopSettingsSchema), total: z.number() });

export const channelSchema = z.object({
  id: z.string(),
  type: z.enum(CHANNEL_TYPES),
  name: z.string(),
  status: z.enum(["active", "paused"]),
  stock_buffer: z.number(),
});
export const channelListSchema = z.object({ items: z.array(channelSchema) });

export type CreateShopBody = z.infer<typeof createShopBodySchema>;
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
export type CreatedShop = z.infer<typeof createdShopSchema>;
export type SandboxBody = z.infer<typeof sandboxBodySchema>;
export type ShopSettings = z.infer<typeof shopSettingsSchema>;
export type PlatformShop = z.infer<typeof platformShopSchema>;
export type DeletedShop = z.infer<typeof deletedShopSchema>;
export type Channel = z.infer<typeof channelSchema>;

export const shopOwnerSchema = z.object({
  user_id: z.string(),
  name: z.string(),
  email: z.string(),
  active: z.boolean(),
  /** How many of the org's shops this owner holds. */
  shop_count: z.number(),
});
export const shopOwnerListSchema = z.object({ items: z.array(shopOwnerSchema) });

export const addOwnerBodySchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  name: z.string().trim().min(1).max(100),
});
export const ownerParamsSchema = z.object({ id: z.uuid(), userId: z.string().min(1) });
export const removedOwnerSchema = z.object({ user_id: z.string() });

/** What adding an owner answers: the owner, plus the one-time password for a new account. */
export const addedOwnerSchema = z.object({
  owner: shopOwnerSchema,
  temporary_password: z.string().optional(),
});

export type ShopOwner = z.infer<typeof shopOwnerSchema>;
export type AddOwnerBody = z.infer<typeof addOwnerBodySchema>;
export type AddedOwner = z.infer<typeof addedOwnerSchema>;
