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
  /** MN operators only: create and list shops (SaaS). */
  platformShopManage: "platform.shop:manage",
} as const;
