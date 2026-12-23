import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { MESSAGES_BILLING } from "./build.js";
import type { PlatformWebhooks } from "./issue.js";
import { applyBillingEvent } from "./paid.js";

/**
 * Gateway callbacks for MN's own account (Omza invoices), at
 * `/v1/platform/billing/webhook/<provider>`; each provider whose MN keys are set answers, so
 * invoices issued before a provider switch still get paid.
 * Public to the staff JWT hook and not rate-limited; MN's own keys verify the call before
 * anything is written.
 */
export const billingWebhookRoutes: FastifyPluginAsyncZod<{
  db: Db;
  webhooks: PlatformWebhooks;
  notify?: readonly string[];
}> = async (app, { db, webhooks, notify }) => {
  app.post(
    "/v1/platform/billing/webhook/:provider",
    {
      config: { public: true, rateLimit: false as const },
      schema: {
        hide: true,
        params: z.object({ provider: z.string().min(1).max(40) }),
        response: {
          200: envelopeSchema(z.object({ duplicate: z.boolean(), ignored: z.boolean() })),
        },
      },
    },
    async (request, reply) => {
      const entry = Object.hasOwn(webhooks, request.params.provider)
        ? webhooks[request.params.provider as keyof PlatformWebhooks]
        : undefined;
      const gateway = entry?.gateway;
      const verified =
        entry &&
        gateway?.method === request.params.provider &&
        gateway.verifyWebhook?.(request.headers, entry.credentials, request.body) === true;
      if (!verified || !gateway) throw new AppError(401, MESSAGES_BILLING.badWebhook);
      const event = gateway.parseWebhook?.(request.body) ?? null;
      reply.ok(
        await applyBillingEvent(db, event, request.body, new Date(), {
          provider: gateway.method,
          log: request.log,
          notify,
        })
      );
    }
  );
};
