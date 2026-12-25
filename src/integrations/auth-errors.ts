import { AppError } from "@mono/server-kit";
import { AuthServiceError } from "./auth-service.js";

export const MESSAGES_AUTH = {
  unavailable: "Layanan akun sedang tidak bisa dihubungi. Coba lagi sebentar.",
  refused: "Perubahan ditolak oleh layanan akun",
} as const;

/** Refusals about the request itself; anything else is our or monexa-auth's trouble. */
const PASSED_ON = new Set([403, 404, 409, 422]);

/**
 * Awaits a monexa-auth call, turning its failure into what the client may see: a refusal keeps
 * its status, anything else is 503 (and `onUnavailable` hears of it).
 */
export async function askAuth<T>(
  request: Promise<T>,
  onUnavailable?: (err: unknown) => void
): Promise<T> {
  try {
    return await request;
  } catch (err) {
    if (!(err instanceof AuthServiceError)) throw err;
    if (err.status && PASSED_ON.has(err.status)) {
      throw new AppError(err.status, err.publicMessage ?? MESSAGES_AUTH.refused, {
        data: err.reason ? { reason: err.reason } : undefined,
      });
    }
    onUnavailable?.(err);
    throw new AppError(503, MESSAGES_AUTH.unavailable, { cause: err });
  }
}
