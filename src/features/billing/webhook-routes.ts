import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import type { GatewayCredentials, PaymentGateway } from "../../ports/payment.js";
import { MESSAGES_BILLING } from "./build.js";
import { applyBillingEvent } from "./paid.js";

/**
 * Xendit callbacks for MN's own account (Omza invoices). Public to the staff JWT hook and
 * not rate-limited; the platform callback token verifies the call before anything is written.
 */
export const billingWebhookRoutes: FastifyPluginAsyncZod<{
  db: Db;
  gateway?: PaymentGateway;
  credentials: GatewayCredentials | null;
}> = async (app, { db, gateway, credentials }) => {
  app.post(
    "/v1/platform/billing/webhook/xendit",
    {
      config: { public: true, rateLimit: false as const },
      schema: {
        hide: true,
        response: {
          200: envelopeSchema(z.object({ duplicate: z.boolean(), ignored: z.boolean() })),
        },
      },
    },
    async (request, reply) => {
      const verified =
        credentials && gateway?.verifyWebhook?.(request.headers, credentials) === true;
      if (!verified || !gateway) throw new AppError(401, MESSAGES_BILLING.badWebhook);
      const event = gateway.parseWebhook?.(request.body) ?? null;
      reply.ok(await applyBillingEvent(db, event, request.body, new Date(), request.log));
    }
  );
};
