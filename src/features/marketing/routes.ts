import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { marketingPatchSchema, marketingSchema } from "./schema.js";
import type { MarketingService } from "./service.js";

export const marketingRoutes: FastifyPluginAsyncZod<{ service: MarketingService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/shop/marketing",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(marketingSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.get(await shopCallerOf(request)));
    }
  );

  app.patch(
    "/v1/shop/marketing",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage),
      schema: { body: marketingPatchSchema, response: { 200: envelopeSchema(marketingSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.update(await shopCallerOf(request), request.body), {
        message: "Pengaturan pemasaran disimpan",
      });
    }
  );
};
