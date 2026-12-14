import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { type BuyerAuth, currentBuyer } from "../../store/buyer-auth.js";
import {
  addressParamsSchema,
  buyerAddressInputSchema,
  buyerAddressPatchSchema,
  buyerAddressSchema,
} from "./schema.js";
import type { BuyerAddressesService } from "./service.js";

/**
 * Saved addresses, mounted at `/store/v1/me/addresses` and, behind the mall client
 * credential (`guard`), at `/store/v1/mall/me/addresses`.
 */
export const buyerAddressRoutes: FastifyPluginAsyncZod<{
  service: BuyerAddressesService;
  auth: BuyerAuth;
  guard?: (request: FastifyRequest) => Promise<void>;
}> = async (app, { service, auth, guard }) => {
  if (guard) app.addHook("onRequest", guard);
  app.addHook("preHandler", auth.requireBuyer);

  app.get(
    "/",
    {
      schema: {
        response: { 200: envelopeSchema(z.object({ items: z.array(buyerAddressSchema) })) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.list(currentBuyer(request).id));
    }
  );

  app.post(
    "/",
    {
      schema: {
        body: buyerAddressInputSchema,
        response: { 201: envelopeSchema(buyerAddressSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.create(currentBuyer(request).id, request.body), {
        code: 201,
        message: "Alamat disimpan",
      });
    }
  );

  app.patch(
    "/:id",
    {
      schema: {
        params: addressParamsSchema,
        body: buyerAddressPatchSchema,
        response: { 200: envelopeSchema(buyerAddressSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.update(currentBuyer(request).id, request.params.id, request.body), {
        message: "Alamat disimpan",
      });
    }
  );

  app.delete(
    "/:id",
    { schema: { params: addressParamsSchema, response: { 200: envelopeSchema(z.null()) } } },
    async (request, reply) => {
      await service.remove(currentBuyer(request).id, request.params.id);
      reply.ok(null, { message: "Alamat dihapus" });
    }
  );
};
