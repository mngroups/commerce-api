import { shopInfoSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import type { ShopInfoService } from "./service.js";

const viewSchema = z.object({ info: shopInfoSchema, locked: z.boolean() });

export const shopInfoRoutes: FastifyPluginAsyncZod<{ service: ShopInfoService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/shop/info",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(viewSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.get(await shopCallerOf(request)));
    }
  );

  app.put(
    "/v1/shop/info",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage),
      schema: { body: shopInfoSchema, response: { 200: envelopeSchema(viewSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.put(await shopCallerOf(request), request.body), {
        message: "Info toko disimpan",
      });
    }
  );
};
