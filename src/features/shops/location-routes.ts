import { shopLocationInputSchema, shopLocationSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { shopIdParamsSchema } from "../plans/schema.js";
import type { ShopLocationService } from "./location.js";

export const shopLocationRoutes: FastifyPluginAsyncZod<{ service: ShopLocationService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/shop/location",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(shopLocationSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.get((await shopCallerOf(request)).shopId));
    }
  );

  app.get(
    "/v1/platform/shops/:id/location",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: { params: shopIdParamsSchema, response: { 200: envelopeSchema(shopLocationSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.getAny(request.params.id));
    }
  );

  app.put(
    "/v1/platform/shops/:id/location",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        params: shopIdParamsSchema,
        body: shopLocationInputSchema,
        response: { 200: envelopeSchema(shopLocationSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.set(request.params.id, request.body), {
        message: "Lokasi toko disimpan",
      });
    }
  );
};
