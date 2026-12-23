import type { Env } from "../../env.js";
import type { GatewayRegistry } from "../../ports/payment.js";
import { createManualTransferProvider } from "./manual-transfer.js";
import { createMidtrans } from "./midtrans.js";
import { createXendit } from "./xendit.js";

/** The gateways the API and the worker share, so a gateway added here reaches both. */
export function gatewaysFromEnv(
  env: Pick<Env, "XENDIT_BASE_URL" | "MIDTRANS_BASE_URL">,
  fetchFn?: typeof fetch
): GatewayRegistry {
  return {
    manual_transfer: createManualTransferProvider(),
    xendit: createXendit({ fetch: fetchFn, baseUrl: env.XENDIT_BASE_URL }),
    midtrans: createMidtrans({ fetch: fetchFn, baseUrl: env.MIDTRANS_BASE_URL }),
  };
}
