import type { ChannelType } from "@mono/commerce";

// TEMPORARY: replaced by `isMallChannel` from @mono/commerce 0.3.0 once it is published.
const MALL_CHANNEL_TYPES: readonly string[] = ["mall", "mall_local", "wholesale"];

/** Channels whose orders the platform brought: the only ones charged a platform fee. */
export function isMallChannel(type: ChannelType): boolean {
  return MALL_CHANNEL_TYPES.includes(type);
}
