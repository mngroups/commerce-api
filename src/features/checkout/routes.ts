import {
  addressSchema,
  checkoutInputSchema,
  checkoutResultSchema,
  shippingQuoteSchema,
  storeOrderSchema,
} from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hashToken } from "../../lib/tokens.js";
import { type BuyerAuth, currentBuyer } from "../../store/buyer-auth.js";
import type { CheckoutService } from "./service.js";

/** Store API (inside the `/store/v1` scope). */
/** Per cart, not per IP: the storefront or mall server calls for every buyer from one address. */
export const checkoutRateLimit = {
  max: 10,
  timeWindow: "1 minute",
  keyGenerator: (request: FastifyRequest) => {
    const token = (request.body as { cart_token?: unknown } | undefined)?.cart_token;
    return typeof token === "string" ? `cart:${hashToken(token)}` : `ip:${request.ip}`;
  },
};

/** The storefront forwards the buyer's host; "" when absent (the platform host is used). */
const shopHost = (request: FastifyRequest): string => {
  const host = request.headers["x-shop-host"];
  return typeof host === "string" ? host : "";
};

/** Each new address costs the shop a paid price check. */
const quoteRateLimit = { ...checkoutRateLimit, max: 20 };

export const checkoutRoutes: FastifyPluginAsyncZod<{
  service: CheckoutService;
  auth: BuyerAuth;
  /** The shop a storefront request is for (`x-shop-host`). */
  shopOf: (request: FastifyRequest) => Promise<string>;
}> = async (app, { service, auth, shopOf }) => {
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
        // A storefront: own-store traffic never pays a mall fee.
        channel: "own_store",
        host: shopHost(request),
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
      reply.ok(await service.pay(request.params.token, shopHost(request)));
    }
  );

  app.post(
    "/orders/:token/cancel",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        params: z.object({ token: z.string().min(1).max(100) }),
        response: { 200: envelopeSchema(storeOrderSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.cancel(request.params.token), { message: "Pesanan dibatalkan" });
    }
  );

  app.post(
    "/shipping/quote",
    {
      config: { rateLimit: quoteRateLimit },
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
      // A storefront shows only its own shop's orders; the mall lists across shops.
      reply.ok(await service.forBuyer(currentBuyer(request).id, await shopOf(request)));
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
      reply.ok(
        await service.oneForBuyer(
          currentBuyer(request).id,
          request.params.id,
          await shopOf(request)
        )
      );
    }
  );
};
