import { checkoutInputSchema, checkoutResultSchema, storeOrderSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { type BuyerAuth, currentBuyer } from "../../store/buyer-auth.js";
import { checkoutRateLimit } from "./routes.js";
import type { CheckoutService } from "./service.js";

/**
 * The mall surface, mounted at `/store/v1/mall`. Every route is gated by the mall client
 * credential: orders placed here are mall orders and pay the shop's mall fee.
 */
export const mallCheckoutRoutes: FastifyPluginAsyncZod<{
  service: CheckoutService;
  auth: BuyerAuth;
  guard: (request: FastifyRequest) => Promise<void>;
}> = async (app, { service, auth, guard }) => {
  app.addHook("onRequest", guard);

  app.post(
    "/checkout",
    {
      config: { rateLimit: checkoutRateLimit },
      schema: {
        body: checkoutInputSchema,
        response: { 201: envelopeSchema(checkoutResultSchema) },
      },
    },
    async (request, reply) => {
      const result = await service.place(request.body, {
        buyer: await auth.buyerOf(request),
        now: new Date(),
        channel: "mall",
      });
      reply.ok(result, { code: 201, message: "Pesanan dibuat" });
    }
  );

  app.get(
    "/me/orders",
    {
      preHandler: auth.requireBuyer,
      schema: { response: { 200: envelopeSchema(z.object({ items: z.array(storeOrderSchema) })) } },
    },
    async (request, reply) => {
      reply.ok(await service.forBuyer(currentBuyer(request).id));
    }
  );

  app.get(
    "/me/orders/:id",
    {
      preHandler: auth.requireBuyer,
      schema: {
        params: z.object({ id: z.uuid() }),
        response: { 200: envelopeSchema(storeOrderSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.oneForBuyer(currentBuyer(request).id, request.params.id));
    }
  );
};
