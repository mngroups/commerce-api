import {
  AD_CLICK_WINDOW_DAYS,
  type Address,
  type CheckoutInput,
  type CheckoutResult,
  hasAd,
  isMallChannel,
  type ShippingQuote,
  type StoreOrder,
} from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type {
  BuyerRow,
  CartItemRow,
  OrderAdClick,
  OrderAttribution,
  OrderRow,
  ShopRow,
} from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { formatLocal } from "../../lib/local-time.js";
import { normalizePhone } from "../../lib/phone.js";
import type { SecretBox } from "../../lib/secret-box.js";
import { hashToken, newToken } from "../../lib/tokens.js";
import type { GatewayRegistry } from "../../ports/payment.js";
import { buyersRepository } from "../buyers/repository.js";
import { cartRepository, type VariantInfo } from "../cart/repository.js";
import { type CartService, MESSAGES_CART, variantLabel } from "../cart/service.js";
import { type MailContent, mailPayload } from "../mail/content.js";
import { codMails } from "../orders/cod-mail.js";
import { nextOrderNumber } from "../orders/numbering.js";
import { ordersRepository as orders } from "../orders/repository.js";
import { MESSAGES_ORDERS, toStoreOrder, trackingOf, transitionOrder } from "../orders/service.js";
import { accountById, resolveGateway } from "../payments/accounts.js";
import type { PaymentService } from "../payments/ensure.js";
import { isMallEligible, isVariantOnMall, MESSAGES_MALL } from "../plans/eligibility.js";
import { entitlementOf } from "../plans/service.js";
import { MESSAGES_PROTECTION } from "../protection/rules.js";
import { inTrial } from "../protection/trial.js";
import { refundsRepository } from "../refunds/repository.js";
import { COD_CONFIRM_MS, codHistory, codOffer, MESSAGE_COD_UNAVAILABLE } from "../shipping/cod.js";
import type { ChosenQuote, QuoteItem, ShippingQuotes } from "../shipping/quotes.js";
import { hasCurrentConsent } from "../shop-consents/service.js";
import { releaseReservation, reserve } from "../stock/service.js";
import { calcDiscount } from "../vouchers/calc.js";
import { vouchersRepository } from "../vouchers/repository.js";
import {
  formatRupiah,
  redeem,
  refusalOf,
  releaseRedemption,
  voucherRefused,
} from "../vouchers/service.js";

export const MESSAGES_CHECKOUT = {
  emptyCart: "Keranjang kosong",
  priceChanged: "Harga berubah",
  badShipping: "Pilihan pengiriman tidak valid",
  unavailable: (name: string) => `Produk ${name} tidak tersedia lagi`,
  demoShop: "Toko demo tidak menerima pesanan",
  codUnavailable: MESSAGE_COD_UNAVAILABLE,
} as const;

/** Decided by the calling surface, never by the buyer: a storefront or the mall. */
export type SurfaceChannel = "own_store" | "mall";

/** Thrown inside the transaction so it rolls back; answered as 409 with the fresh cart. */
class PriceChanged extends Error {}

/** A bank-transfer order: where to pay, or that the seller will say. */
function transferMail(order: OrderRow, shop: ShopRow, payBefore: string): MailContent {
  const bank = shop.bankTransfer;
  const received = `Terima kasih! Pesananmu dari ${shop.name} sudah kami terima.`;
  return {
    title: "Tinggal bayar",
    intro: bank
      ? `${received} Transfer ke rekening ini:`
      : `${received} Penjual akan menghubungimu untuk pembayaran.`,
    rows: [
      ...(bank
        ? [
            { label: "Bank", value: bank.bank },
            { label: "Nomor rekening", value: bank.account_number },
            { label: "Atas nama", value: bank.account_name },
          ]
        : []),
      { label: "Pesanan", value: order.number },
      { label: "Total", value: formatRupiah(order.total) },
      { label: "Bayar sebelum", value: payBefore },
    ],
    note: "Pesanan batal otomatis kalau lewat batas waktu.",
  };
}

type ShopPlan = {
  shop: ShopRow;
  items: { item: CartItemRow; info: VariantInfo }[];
  subtotal: number;
  voucherCode: string | null;
  discount: number;
  quote: ChosenQuote;
  total: number;
};

const HOUR_MS = 60 * 60 * 1000;

/** The buyer's consented ad ids; null when none came (no consent, or nothing to send). */
export function attributionOf(input: Pick<CheckoutInput, "attribution">): OrderAttribution | null {
  const a = input.attribution;
  if (!a || Object.values(a).every((v) => !v)) return null;
  return {
    fbp: a.fbp || null,
    fbc: a.fbc || null,
    ttp: a.ttp || null,
    ttclid: a.ttclid || null,
    user_agent: a.user_agent || null,
  };
}

/**
 * The Meta ad click to record on an order, or null. Only a storefront order on a real shop keeps
 * one, and only while the click names an ad or campaign and sits inside the attribution window
 * (a click stamped in the future is a fast buyer clock: kept, with clicked_at set to now).
 */
export function adClickOf(
  input: Pick<CheckoutInput, "ad_click">,
  shop: { isSandbox: boolean; isDemo: boolean },
  channelType: string,
  now: Date
): OrderAdClick | null {
  const click = input.ad_click;
  if (!click || !hasAd(click)) return null;
  if (shop.isSandbox || shop.isDemo || channelType !== "own_store") return null;
  const age = now.getTime() - new Date(click.clicked_at).getTime();
  if (age > AD_CLICK_WINDOW_DAYS * 24 * HOUR_MS) return null;
  return age < 0 ? { ...click, clicked_at: now.toISOString() } : click;
}

export function createCheckoutService(
  db: Db,
  deps: {
    gateways: GatewayRegistry;
    box: SecretBox | null;
    payments: PaymentService;
    shipping: ShippingQuotes;
    carts: CartService;
    /** Where a failed post-commit gateway call is reported (the order still stands). */
    log?: { warn(obj: object, msg: string): void };
  }
) {
  async function shopOrFail(tx: Db, id: string): Promise<ShopRow> {
    const shop = await orders.shop(tx, id);
    if (shop?.status !== "active") throw new AppError(404, "Toko tidak ditemukan");
    if (shop.ordersFrozenAt) throw new AppError(409, MESSAGES_PROTECTION.frozen);
    return shop;
  }

  const quoteItems = (items: { info: VariantInfo; item: CartItemRow }[]): QuoteItem[] =>
    items.map(({ info, item }) => ({
      variantId: info.variantId,
      name: info.productName,
      price: info.price,
      qty: item.qty,
      weightGrams: info.weightGrams,
    }));

  /** Everything checked and priced per shop; no writes yet. */
  async function plan(
    tx: Db,
    input: CheckoutInput,
    cartId: string,
    items: CartItemRow[],
    now: Date
  ): Promise<ShopPlan[]> {
    const info = await cartRepository.variantInfo(
      tx,
      items.map((i) => i.variantId)
    );
    let drifted = false;
    const byShop = new Map<string, { item: CartItemRow; info: VariantInfo }[]>();
    for (const item of items) {
      const v = info.get(item.variantId) as VariantInfo;
      if (!v.sellable) throw new AppError(422, MESSAGES_CHECKOUT.unavailable(v.productName));
      if (v.price !== item.seenUnitPrice) drifted = true;
      byShop.set(item.shopId, [...(byShop.get(item.shopId) ?? []), { item, info: v }]);
    }
    const plans: ShopPlan[] = [];
    for (const [shopId, shopItems] of byShop) {
      const shop = await shopOrFail(tx, shopId);
      const subtotal = shopItems.reduce((s, { item, info: v }) => s + v.price * item.qty, 0);
      const code = input.vouchers[shopId]?.trim().toUpperCase() ?? null;
      let discount = 0;
      if (code) {
        const v = await vouchersRepository.findByCode(tx, shopId, code);
        const result = v ? calcDiscount(v, subtotal, now) : null;
        if (!result?.ok) throw voucherRefused(refusalOf(v, result));
        discount = result.amount;
      }
      const chosen = input.shipping[shopId]?.option_id;
      if (!chosen) throw new AppError(422, MESSAGES_CHECKOUT.badShipping);
      const quote = await deps.shipping.chosen(tx, {
        shop,
        cartId,
        destination: input.address,
        items: quoteItems(shopItems),
        optionId: chosen,
        now,
      });
      // Expired, or priced for another cart or address: the buyer must see the new prices.
      if (!quote) throw new PriceChanged();
      plans.push({
        shop,
        items: shopItems,
        subtotal,
        voucherCode: code,
        discount,
        quote,
        total: subtotal - discount + quote.cost,
      });
    }
    const grand = plans.reduce((s, p) => s + p.total, 0);
    if (drifted || grand !== input.expected_total) throw new PriceChanged();
    return plans;
  }

  async function placeIn(
    tx: Db,
    input: CheckoutInput,
    ctx: { buyer: BuyerRow | null; now: Date; channel: SurfaceChannel }
  ): Promise<{ result: CheckoutResult; gatewayOrders: string[] }> {
    const cart = await cartRepository.byTokenHash(tx, hashToken(input.cart_token), { lock: true });
    if (!cart) throw new AppError(404, MESSAGES_CART.notFound);
    const all = await cartRepository.items(tx, cart.id);
    // One shop per checkout: other shops' items stay in the cart.
    const items = all.filter((i) => i.shopId === input.shop_id);
    if (items.length === 0) throw new AppError(422, MESSAGES_CHECKOUT.emptyCart);
    const plans = await plan(tx, input, cart.id, items, ctx.now);
    if (plans.some((p) => p.shop.isDemo)) throw new AppError(409, MESSAGES_CHECKOUT.demoShop);
    const cod = input.payment === "cod";
    // Mode uji: a sandbox shop's money is simulated, and COD would be real cash.
    if (cod && plans.some((p) => p.shop.isSandbox))
      throw new AppError(422, MESSAGES_CHECKOUT.codUnavailable);
    const phoneE164 = normalizePhone(input.address.phone);
    if (cod) {
      // The quote's promise is checked again on the final total, after any voucher.
      for (const p of plans) {
        const refused = phoneE164 ? (await codHistory(tx, p.shop.id, phoneE164)).refused : 0;
        const ok = codOffer({
          account: p.quote.account,
          serviceCod: p.quote.cod,
          total: p.total,
          phoneE164,
          refused,
        });
        if (!ok) throw new AppError(422, MESSAGES_CHECKOUT.codUnavailable);
      }
    }
    if (ctx.channel === "mall") {
      for (const p of plans) {
        if (!(await isMallEligible(tx, p.shop.id))) {
          throw new AppError(422, MESSAGES_MALL.unavailable);
        }
        // A product the seller kept off the mall can't be bought there, even in a shared cart.
        for (const { item, info } of p.items) {
          if (!(await isVariantOnMall(tx, item.variantId))) {
            throw new AppError(422, MESSAGES_MALL.productOff(info.productName));
          }
        }
      }
    }

    let buyer =
      ctx.buyer ??
      (await buyersRepository.upsertBuyerByEmail(tx, input.email.trim().toLowerCase()));
    if (ctx.buyer && (!buyer.name || !buyer.phone)) {
      // A logged-in (verified) buyer's first address fills their empty profile; the phone
      // stays unverified. A guest's details stay on the order only: anyone can type an email.
      buyer = await buyersRepository.updateBuyer(tx, buyer.id, {
        name: buyer.name ?? input.address.recipient,
        phone: buyer.phone ?? input.address.phone,
      });
    }
    // The contact email for this checkout. A phone-only buyer types one; it is never written
    // to `buyers.email`, so typing someone else's email can't claim their account.
    const email = buyer.email ?? input.email.trim().toLowerCase();
    const checkout = await orders.insertCheckout(tx, {
      buyerId: buyer.id,
      email,
      total: plans.reduce((s, p) => s + p.total, 0),
    });

    const placed: StoreOrder[] = [];
    const gatewayOrders: string[] = [];
    // Shop id order: the per-shop advisory locks are taken in one global order.
    plans.sort((x, y) => x.shop.id.localeCompare(y.shop.id));
    for (const p of plans) {
      const channel = await orders.shopChannel(tx, p.shop.id, ctx.channel);
      if (!channel) throw new AppError(404, "Toko tidak ditemukan");
      // The rate is fixed now: a later plan or override change never touches this order.
      const platformFeeBps = isMallChannel(channel.type)
        ? ((await entitlementOf(tx, p.shop.id))?.mallFeeBps ?? 0)
        : 0;
      const status = newToken();
      // A COD order waits a day for the seller, whatever the shop's payment window.
      const expiresAt = new Date(
        ctx.now.getTime() + (cod ? COD_CONFIRM_MS : p.shop.orderExpiryHours * HOUR_MS)
      );
      const { method, accountId } = cod
        ? { method: "cod" as const, accountId: null }
        : await resolveGateway(tx, p.shop, deps.gateways, deps.box).then((r) => {
            // A trial shop takes no manual transfer: without a gateway it is COD only.
            if (inTrial(p.shop) && r.gateway.method === "manual_transfer")
              throw new AppError(422, MESSAGES_PROTECTION.codOnly);
            return { method: r.gateway.method, accountId: r.accountId };
          });
      // A trial shop without the seller's refund consent is COD only as well.
      if (!cod && inTrial(p.shop) && !(await hasCurrentConsent(tx, p.shop.id)))
        throw new AppError(422, MESSAGES_PROTECTION.codOnly);
      const firstStatus = cod ? "awaiting_confirmation" : "pending_payment";
      const order = await orders.insertOrder(tx, {
        shopId: p.shop.id,
        channelId: channel.id,
        checkoutId: checkout.id,
        buyerId: buyer.id,
        buyerSnapshot: { email, name: input.address.recipient, phone: input.address.phone },
        buyerPhoneE164: phoneE164,
        number: await nextOrderNumber(tx, p.shop.id, ctx.now),
        status: firstStatus,
        statusTokenHash: status.hash,
        subtotal: p.subtotal,
        discountAmount: p.discount,
        voucherCode: p.voucherCode,
        shippingCost: p.quote.cost,
        total: p.total,
        paymentMethod: method,
        platformFeeBps,
        paymentAccountId: accountId,
        paymentExpiresAt: expiresAt,
        address: { ...input.address },
        courier: p.quote.courier,
        service: p.quote.service,
        courierCode: p.quote.courierCode,
        serviceCode: p.quote.serviceCode,
        attribution: attributionOf(input),
        adClick: adClickOf(input, p.shop, channel.type, ctx.now),
      });
      const lines = await orders.insertLines(
        tx,
        p.items.map(({ item, info }) => ({
          orderId: order.id,
          shopId: p.shop.id,
          variantId: info.variantId,
          productName: info.productName,
          variantLabel: variantLabel(info),
          sku: info.sku,
          unitPrice: info.price,
          qty: item.qty,
          weightGrams: info.weightGrams,
          lineTotal: info.price * item.qty,
        }))
      );
      await orders.insertHistory(tx, {
        shopId: p.shop.id,
        orderId: order.id,
        fromStatus: null,
        toStatus: firstStatus,
        source: "buyer",
        actor: email,
      });
      await reserve(tx, {
        shopId: p.shop.id,
        orderId: order.id,
        lines: p.items.map(({ item }) => ({ variantId: item.variantId, qty: item.qty })),
        channelId: channel.id,
        expiresAt,
        actor: email,
      });
      // After the variants: every path locks variants before the voucher.
      if (p.voucherCode) {
        await redeem(tx, {
          shopId: p.shop.id,
          code: p.voucherCode,
          orderId: order.id,
          buyerEmail: email,
          subtotal: p.subtotal,
          now: ctx.now,
        });
      }
      const view = toStoreOrder(
        order,
        lines,
        p.shop,
        status.token,
        null,
        (await trackingOf(tx, [order])).get(order.id)
      );
      await enqueue(tx, {
        shopId: p.shop.id,
        topic: "order.status_changed",
        payload: { order_id: order.id, number: order.number, from: null, to: firstStatus },
      });
      if (cod) {
        for (const mail of codMails({ order, shop: p.shop })) {
          await enqueue(tx, { shopId: p.shop.id, topic: "notification.send", payload: mail });
        }
      } else if (accountId) {
        // Gateway orders mail their payment link once it exists (`ensurePayment`).
        gatewayOrders.push(order.id);
      } else {
        await enqueue(tx, {
          shopId: p.shop.id,
          topic: "notification.send",
          payload: mailPayload(
            email,
            `Menunggu pembayaran — ${order.number}`,
            transferMail(order, p.shop, formatLocal(expiresAt, p.shop.timezone))
          ),
        });
      }
      placed.push(view);
    }
    if (items.length === all.length) await cartRepository.deleteCart(tx, cart.id);
    else
      await cartRepository.deleteItems(
        tx,
        items.map((i) => i.id)
      );
    return { result: { checkout_id: checkout.id, orders: placed }, gatewayOrders };
  }

  /**
   * After commit: create each gateway order's payment; a gateway failure leaves url null.
   * `host`: a storefront checkout, whose buyer the hosted page sends back to the order page.
   */
  async function attachPayments(
    result: CheckoutResult,
    ids: string[],
    host: string | undefined
  ): Promise<CheckoutResult> {
    for (const id of ids) {
      const view = result.orders.find((o) => o.id === id);
      const token = view?.status_token;
      try {
        const order = await deps.payments.ensurePayment(id, {
          fresh: true,
          ...(host !== undefined && token && { returnTo: { token, host } }),
        });
        if (view) view.payment.url = order.paymentUrl ?? null;
      } catch (err) {
        deps.log?.warn({ err, orderId: id }, "payment link not created at checkout");
      }
    }
    return result;
  }

  return {
    /**
     * One transaction for every shop in the cart: all orders are placed or none. A changed
     * price or total answers 409 with the refreshed cart and holds no stock.
     */
    async place(
      input: CheckoutInput,
      ctx: {
        buyer: BuyerRow | null;
        now: Date;
        channel: SurfaceChannel;
        /** The storefront host the buyer shops on (own store only; "" when not sent). */
        host?: string;
      }
    ): Promise<CheckoutResult> {
      try {
        // system: a checkout is not yet any shop's; every lookup names its shop explicitly.
        const { result, gatewayOrders } = await withSystem(db, (tx) => placeIn(tx, input, ctx));
        return await attachPayments(result, gatewayOrders, ctx.host);
      } catch (err) {
        if (!(err instanceof PriceChanged)) throw err;
        const cart = await deps.carts.get(input.cart_token);
        throw new AppError(409, MESSAGES_CHECKOUT.priceChanged, { data: { cart } });
      }
    },

    async quote(p: {
      shop_id: string;
      cart_token: string;
      address: Address;
    }): Promise<ShippingQuote[]> {
      // system: one checkout spans shops; every lookup names its shop explicitly.
      const asked = await withSystem(db, async (tx) => {
        const shop = await shopOrFail(tx, p.shop_id);
        const cart = await cartRepository.byTokenHash(tx, hashToken(p.cart_token));
        if (!cart) throw new AppError(404, MESSAGES_CART.notFound);
        const items = (await cartRepository.items(tx, cart.id)).filter((i) => i.shopId === shop.id);
        const info = await cartRepository.variantInfo(
          tx,
          items.map((i) => i.variantId)
        );
        const priced = items.map((item) => ({
          item,
          info: info.get(item.variantId) as VariantInfo,
        }));
        return { shop, cartId: cart.id, items: quoteItems(priced) };
      });
      // After the transaction: this may ask the shop's courier account.
      return deps.shipping.quote({ ...asked, destination: p.address, now: new Date() });
    },

    /**
     * The buyer's "pay now": a gateway order gets (or keeps) its hosted payment link; a
     * manual-transfer order answers its transfer instructions.
     */
    async pay(token: string, host?: string): Promise<StoreOrder> {
      // system: a guest token names no shop until its order is found.
      const found = await withSystem(db, (tx) => orders.byTokenHash(tx, hashToken(token)));
      if (!found) throw new AppError(404, MESSAGES_ORDERS.notFound);
      const order = found.paymentAccountId
        ? await deps.payments.ensurePayment(found.id, { returnTo: { token, host } })
        : found;
      // system: as above; the order names its shop.
      return withSystem(db, async (tx) => {
        const shop = (await orders.shop(tx, order.shopId)) as ShopRow;
        const account = order.paymentAccountId
          ? await accountById(tx, order.paymentAccountId)
          : null;
        const lines = await orders.linesOf(tx, [order.id]);
        const refund = (await refundsRepository.forOrders(tx, [order.id])).get(order.id) ?? null;
        return toStoreOrder(
          order,
          lines,
          shop,
          null,
          account?.clientKey ?? null,
          (await trackingOf(tx, [order])).get(order.id),
          refund
        );
      });
    },

    /**
     * The buyer takes back a COD order the shop has not accepted yet: stock and voucher use
     * go back. Anything else (prepaid, or already accepted) answers 422.
     */
    cancel(token: string): Promise<StoreOrder> {
      // system: a guest token names no shop until its order is found; the order names it.
      return withSystem(db, async (tx) => {
        const found = await orders.byTokenHash(tx, hashToken(token));
        if (!found) throw new AppError(404, MESSAGES_ORDERS.notFound);
        const order = (await orders.lock(tx, found.id)) as OrderRow;
        if (order.status !== "awaiting_confirmation") {
          throw new AppError(422, MESSAGES_ORDERS.badTransition);
        }
        const actor = order.buyerSnapshot.email ?? "buyer";
        const cancelled = await transitionOrder(tx, {
          order,
          to: "cancelled",
          source: "buyer",
          actor,
        });
        await releaseReservation(tx, order.id, actor);
        await releaseRedemption(tx, order.id);
        const shop = (await orders.shop(tx, order.shopId)) as ShopRow;
        return toStoreOrder(
          cancelled,
          await orders.linesOf(tx, [order.id]),
          shop,
          null,
          null,
          (await trackingOf(tx, [cancelled])).get(order.id)
        );
      });
    },

    /** Guest status lookup by the token from the checkout result. */
    byToken(token: string): Promise<StoreOrder> {
      // system: one checkout spans shops; every lookup names its shop explicitly.
      return withSystem(db, async (tx) => {
        const order = await orders.byTokenHash(tx, hashToken(token));
        if (!order) throw new AppError(404, MESSAGES_ORDERS.notFound);
        const shop = (await orders.shop(tx, order.shopId)) as ShopRow;
        const refund = (await refundsRepository.forOrders(tx, [order.id])).get(order.id) ?? null;
        return toStoreOrder(
          order,
          await orders.linesOf(tx, [order.id]),
          shop,
          null,
          null,
          (await trackingOf(tx, [order])).get(order.id),
          refund
        );
      });
    },

    /** Across shops on the mall; only `shopId`'s orders on a shop's storefront. */
    forBuyer(buyerId: string, shopId?: string): Promise<{ items: StoreOrder[] }> {
      // system: the mall lists a buyer's orders across shops; every lookup names its shop.
      return withSystem(db, async (tx) => {
        const rows = await orders.byBuyer(tx, buyerId, 50, shopId);
        const lines = await orders.linesOf(
          tx,
          rows.map((o) => o.id)
        );
        const shops = new Map<string, ShopRow>();
        for (const id of new Set(rows.map((o) => o.shopId)))
          shops.set(id, (await orders.shop(tx, id)) as ShopRow);
        const tracking = await trackingOf(tx, rows);
        const refunds = await refundsRepository.forOrders(
          tx,
          rows.map((o) => o.id)
        );
        return {
          items: rows.map((o) =>
            toStoreOrder(
              o,
              lines,
              shops.get(o.shopId) as ShopRow,
              null,
              null,
              tracking.get(o.id),
              refunds.get(o.id) ?? null
            )
          ),
        };
      });
    },

    /** One of the buyer's orders; 404 for a missing one, another buyer's or another shop's. */
    oneForBuyer(buyerId: string, id: string, shopId?: string): Promise<StoreOrder> {
      // system: the mall spans shops; the buyer and shop filters scope every lookup.
      return withSystem(db, async (tx) => {
        const order = await orders.ofBuyer(tx, buyerId, id, shopId);
        if (!order) throw new AppError(404, MESSAGES_ORDERS.notFound);
        const shop = (await orders.shop(tx, order.shopId)) as ShopRow;
        const refund = (await refundsRepository.forOrders(tx, [order.id])).get(order.id) ?? null;
        return toStoreOrder(
          order,
          await orders.linesOf(tx, [order.id]),
          shop,
          null,
          null,
          (await trackingOf(tx, [order])).get(order.id),
          refund
        );
      });
    },
  };
}

export type CheckoutService = ReturnType<typeof createCheckoutService>;
