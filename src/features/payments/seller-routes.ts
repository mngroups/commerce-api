import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import type { PaymentAccountService } from "./seller-service.js";

export const paymentAccountSchema = z
  .object({
    provider: z.enum(["xendit", "midtrans"]),
    status: z.literal("active"),
    connected_at: z.string(),
    last_webhook_at: z.string().nullable(),
    webhook_url: z.string(),
    /** Midtrans Client Key (public): set, buyers pay in a popup on the storefront. */
    client_key: z.string().nullable(),
  })
  .nullable();

export const connectBodySchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("xendit"),
    secret_key: z.string().trim().min(1).max(200),
    callback_token: z.string().trim().min(1).max(200),
  }),
  z.object({
    provider: z.literal("midtrans"),
    server_key: z.string().trim().min(1).max(200),
    // Signs notifications since 2026-10-28 (Settings → Access Keys → Signature Secret Key).
    signature_key: z.string().trim().min(1).max(200),
    /** Required: buyers pay in the Snap popup on the storefront, not on Midtrans' own page. */
    client_key: z
      .string({ error: "Client Key wajib diisi" })
      .trim()
      .min(1, "Client Key wajib diisi")
      .max(200),
  }),
]);

const PROVIDER_NAMES = { xendit: "Xendit", midtrans: "Midtrans" } as const;

/** Seller API: the shop's own gateway account. Secrets are write-only. */
export const paymentAccountRoutes: FastifyPluginAsyncZod<{
  service: PaymentAccountService;
  publicApiUrl?: string;
}> = async (app, { service, publicApiUrl }) => {
  const manage = app.requirePermission(PERMISSIONS.settingsManage);
  const response = { 200: envelopeSchema(paymentAccountSchema) };
  /** Where the gateway can reach this API; the request's own origin when unset. */
  const baseOf = (request: FastifyRequest) =>
    publicApiUrl ?? `${request.protocol}://${request.host}`;

  app.get(
    "/v1/shop/payment-account",
    { preHandler: manage, schema: { response } },
    async (request, reply) => {
      reply.ok(await service.get(await shopCallerOf(request), baseOf(request)));
    }
  );

  app.put(
    "/v1/shop/payment-account",
    { preHandler: manage, schema: { body: connectBodySchema, response } },
    async (request, reply) => {
      reply.ok(await service.connect(await shopCallerOf(request), request.body, baseOf(request)), {
        message: `${PROVIDER_NAMES[request.body.provider]} terhubung`,
      });
    }
  );

  app.delete(
    "/v1/shop/payment-account",
    { preHandler: manage, schema: { response } },
    async (request, reply) => {
      reply.ok(await service.disconnect(await shopCallerOf(request)), {
        message: "Pembayaran online diputuskan",
      });
    }
  );
};
