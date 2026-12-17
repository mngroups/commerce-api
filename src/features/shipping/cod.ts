import { and, count, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { orders, type ShopShippingAccountRow } from "../../db/schema/index.js";

/** A number whose COD parcels came back this often is offered prepaid only, in that shop. */
export const COD_REFUSAL_LIMIT = 2;
/** How long a COD order waits for the seller before it lapses. */
export const COD_CONFIRM_MS = 24 * 60 * 60 * 1000;
export const MESSAGE_COD_UNAVAILABLE = "COD tidak tersedia untuk pesanan ini";
/** The seller is reminded this long before a COD order lapses. */
export const COD_REMIND_BEFORE_MS = 6 * 60 * 60 * 1000;

export const MESSAGES_COD = {
  stockGone: "Stok habis",
  notPaid: "Pesanan COD dibayar saat barang diterima",
  nothingToRefund: "Pesanan COD belum dibayar, jadi tidak ada dana yang dikembalikan",
  courierOnly: "Pesanan COD dikirim lewat kurir yang dipesan di sini",
  serviceNoCod: "Layanan kurir ini tidak menerima COD",
  completesOnDelivery: "Pesanan COD selesai otomatis saat kurir mengantarnya",
} as const;

/** The number's history in one shop: every completed order, and refused COD parcels. */
export async function codHistory(
  tx: Db,
  shopId: string,
  phoneE164: string,
  /** The order being looked at, which never counts toward its own history. */
  exceptOrderId?: string
): Promise<{ completed: number; refused: number }> {
  const mine = and(
    eq(orders.shopId, shopId),
    eq(orders.buyerPhoneE164, phoneE164),
    exceptOrderId ? ne(orders.id, exceptOrderId) : undefined
  );
  const [done] = await tx
    .select({ n: count() })
    .from(orders)
    .where(and(mine, eq(orders.status, "completed")));
  const [back] = await tx
    .select({ n: count() })
    .from(orders)
    .where(
      and(mine, eq(orders.paymentMethod, "cod"), inArray(orders.status, ["returning", "returned"]))
    );
  return { completed: done?.n ?? 0, refused: back?.n ?? 0 };
}

/** The one rule for quotes and for checkout. */
export function codOffer(p: {
  account: ShopShippingAccountRow | null;
  serviceCod: boolean;
  total: number;
  phoneE164: string | null;
  refused: number;
}): boolean {
  if (!p.account?.codEnabled || !p.serviceCod || !p.phoneE164) return false;
  if (p.total <= 0 || p.total > p.account.codLimit) return false;
  return p.refused < COD_REFUSAL_LIMIT;
}
