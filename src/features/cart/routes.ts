import { cartAddInputSchema, cartSchema, cartUpdateInputSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { type BuyerAuth, currentBuyer } from "../../store/buyer-auth.js";
import type { CartService } from "./service.js";

/** The storefront keeps the token in an httpOnly cookie and forwards it as `x-cart-token`. */
const tokenOf = (request: FastifyRequest): string | null => {
  const value = request.headers["x-cart-token"];
  return typeof value === "string" && value.length > 0 ? value : null;
};
const itemParams = z.object({ id: z.uuid() });
const cartResponse = { 200: envelopeSchema(cartSchema) };

export const cartRoutes: FastifyPluginAsyncZod<{ service: CartService; auth: BuyerAuth }> = async (
  app,
  { service, auth }
) => {
  app.post(
    "/cart",
    { schema: { response: { 201: envelopeSchema(cartSchema) } } },
    async (_request, reply) => {
      reply.ok(await service.create(), { code: 201 });
    }
  );

  app.get("/cart", { schema: { response: cartResponse } }, async (request, reply) => {
    reply.ok(await service.get(tokenOf(request)));
  });

  app.post(
    "/cart/items",
    { schema: { body: cartAddInputSchema, response: cartResponse } },
    async (request, reply) => {
      reply.ok(await service.add(tokenOf(request), request.body));
    }
  );

  app.patch(
    "/cart/items/:id",
    { schema: { params: itemParams, body: cartUpdateInputSchema, response: cartResponse } },
    async (request, reply) => {
      reply.ok(await service.update(tokenOf(request), request.params.id, request.body.qty));
    }
  );

  app.delete(
    "/cart/items/:id",
    { schema: { params: itemParams, response: cartResponse } },
    async (request, reply) => {
      reply.ok(await service.remove(tokenOf(request), request.params.id));
    }
  );

  app.post(
    "/cart/merge",
    { preHandler: auth.requireBuyer, schema: { response: cartResponse } },
    async (request, reply) => {
      reply.ok(await service.merge(tokenOf(request), currentBuyer(request).id));
    }
  );
};
