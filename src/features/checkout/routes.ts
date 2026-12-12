import {
  addressSchema,
  checkoutInputSchema,
  checkoutResultSchema,
  shippingQuoteSchema,
  storeOrderSchema,
} from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hashToken } from "../../lib/tokens.js";
import { type BuyerAuth, currentBuyer } from "../../store/buyer-auth.js";
import type { CheckoutService } from "./service.js";

/** Store API (inside the `/store/v1` scope). */
export const checkoutRoutes: FastifyPluginAsyncZod<{
  service: CheckoutService;
  auth: BuyerAuth;
}> = async (app, { service, auth }) => {
  app.post(
    "/checkout",
    {
      // Per cart, not per IP: the storefront server calls for every buyer from one address.
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "1 minute",
          keyGenerator: (request) => {
            const token = (request.body as { cart_token?: unknown } | undefined)?.cart_token;
            return typeof token === "string" ? `cart:${hashToken(token)}` : `ip:${request.ip}`;
          },
        },
      },
      schema: {
        body: checkoutInputSchema,
        response: { 201: envelopeSchema(checkoutResultSchema) },
      },
    },
    async (request, reply) => {
      const result = await service.place(request.body, {
        buyer: await auth.buyerOf(request),
        now: new Date(),
        // A storefront: own-store traffic never pays a mall fee.
        channel: "own_store",
      });
      reply.ok(result, { code: 201, message: "Pesanan dibuat" });
    }
  );

  app.post(
    "/orders/:token/pay",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        params: z.object({ token: z.string().min(1).max(100) }),
        response: { 200: envelopeSchema(storeOrderSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.pay(request.params.token));
    }
  );

  app.post(
    "/shipping/quote",
    {
      schema: {
        body: z.object({
          shop_id: z.uuid(),
          cart_token: z.string().min(1),
          address: addressSchema,
        }),
        response: { 200: envelopeSchema(z.array(shippingQuoteSchema)) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.quote(request.body));
    }
  );

  app.get(
    "/orders/:token",
    {
      schema: {
        params: z.object({ token: z.string().min(1).max(100) }),
        response: { 200: envelopeSchema(storeOrderSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.byToken(request.params.token));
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
};
