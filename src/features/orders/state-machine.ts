import type { ChannelType, OrderStatus } from "@mono/commerce";
import type { StatusSource } from "../../db/schema/index.js";

/** Direct: our own checkout (own store, mall). External: a marketplace drives the status. */
export type ChannelKind = "direct" | "external";

export const channelKind = (type: ChannelType): ChannelKind =>
  type === "own_store" || type === "mall" ? "direct" : "external";

type Edge = { to: OrderStatus; sources: StatusSource[] };
const edges = (to: OrderStatus[], sources: StatusSource[]): Edge[] =>
  to.map((t) => ({ to: t, sources }));

const DIRECT: Partial<Record<OrderStatus, Edge[]>> = {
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

/** The same graph, driven by the channel; the seller only enters tracking (→ shipped). */
const EXTERNAL: Partial<Record<OrderStatus, Edge[]>> = Object.fromEntries(
  Object.entries(DIRECT).map(([from, list]) => [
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
