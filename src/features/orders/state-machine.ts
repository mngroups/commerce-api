import type { ChannelType, OrderStatus } from "@mono/commerce";
import type { StatusSource } from "../../db/schema/index.js";

/** Direct: our own checkout (own store, mall). External: a marketplace drives the status. */
export type ChannelKind = "direct" | "external";

export const channelKind = (type: ChannelType): ChannelKind =>
  type === "own_store" || type === "mall" ? "direct" : "external";

type Edge = { to: OrderStatus; sources: StatusSource[] };
const edges = (to: OrderStatus[], sources: StatusSource[]): Edge[] =>
  to.map((t) => ({ to: t, sources }));
const without = (list: Edge[] = [], to: OrderStatus): Edge[] => list.filter((e) => e.to !== to);

/** The steps every channel shares. */
const BASE: Partial<Record<OrderStatus, Edge[]>> = {
  pending_payment: [
    { to: "paid", sources: ["seller", "system"] },
    { to: "cancelled", sources: ["seller", "buyer"] },
    { to: "expired", sources: ["system"] },
  ],
  // A late transfer: the seller confirms after the sweep expired the order (Task 13).
  expired: [{ to: "paid", sources: ["seller"] }],
  paid: edges(["processing", "shipped", "cancelled", "refunded"], ["seller"]),
  processing: edges(["shipped", "cancelled", "refunded"], ["seller"]),
  shipped: [{ to: "completed", sources: ["seller", "system"] }],
};

/**
 * Our own checkouts, plus the steps our couriers report. The system may only move an order as
 * far as the courier saw the parcel; the seller says when the goods are really back.
 */
const DIRECT: Partial<Record<OrderStatus, Edge[]>> = {
  ...BASE,
  // Cash on delivery: the seller accepts or rejects; the buyer may cancel; 24 hours lapse it.
  awaiting_confirmation: [
    { to: "processing", sources: ["seller"] },
    { to: "cancelled", sources: ["seller", "buyer", "system"] },
  ],
  // The system cancels a paid order whose ship deadline lapsed (buyer protection refund).
  paid: [
    { to: "processing", sources: ["seller", "system"] },
    { to: "cancelled", sources: ["seller", "system"] },
    ...without(without(BASE.paid, "processing"), "cancelled"),
  ],
  processing: [
    { to: "shipped", sources: ["seller", "system"] },
    { to: "cancelled", sources: ["seller", "system"] },
    ...without(without(BASE.processing, "shipped"), "cancelled"),
  ],
  shipped: [...(BASE.shipped ?? []), { to: "returning", sources: ["system"] }],
  returning: [{ to: "returned", sources: ["seller"] }],
  returned: [{ to: "refunded", sources: ["seller"] }],
};

/** The shared graph, driven by the channel; the seller only enters tracking (→ shipped). */
const EXTERNAL: Partial<Record<OrderStatus, Edge[]>> = Object.fromEntries(
  Object.entries(BASE).map(([from, list]) => [
    from,
    list.map((e) => ({
      to: e.to,
      sources:
        (from === "paid" || from === "processing") && e.to === "shipped"
          ? (["channel", "seller"] as StatusSource[])
          : (["channel"] as StatusSource[]),
    })),
  ])
);

export const TRANSITIONS: Record<ChannelKind, Partial<Record<OrderStatus, Edge[]>>> = {
  direct: DIRECT,
  external: EXTERNAL,
};

export function canTransition(
  kind: ChannelKind,
  from: OrderStatus,
  to: OrderStatus,
  source: StatusSource
): boolean {
  return (TRANSITIONS[kind][from] ?? []).some((e) => e.to === to && e.sources.includes(source));
}
