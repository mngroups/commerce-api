/**
 * This app's permission strings, used with `app.requirePermission(...)`. They are
 * granted per client in monexa-auth (the active org is the shop); add new ones here first.
 */
export const PERMISSIONS = {
  productManage: "shop.product:manage",
  orderView: "shop.order:view",
  orderManage: "shop.order:manage",
  customerView: "shop.customer:view",
  customerExport: "shop.customer:export",
  voucherManage: "shop.voucher:manage",
  settingsManage: "shop.settings:manage",
  /** Seller owners: who uses the shop, and with which roles. */
  staffManage: "shop.staff:manage",
  /** Seller owners: MN's invoices to this shop. */
  billingView: "shop.billing:view",
  /** Seller owners: buy add-ons (paid services) for the shop. */
  addonManage: "shop.addon:manage",
  /** MN operators only: create and list shops (SaaS). */
  platformShopManage: "platform.shop:manage",
  /** MN operators only: issue, void and adjust invoices to shops. */
  platformBillingManage: "platform.billing:manage",
  /** MN operators only: the add-on catalog and the queue of bought add-ons. */
  platformAddonManage: "platform.addon:manage",
  /** MN operators only: plan prices and limits. */
  platformPlanManage: "platform.plan:manage",
} as const;
