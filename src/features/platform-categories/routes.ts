import { platformCategorySchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { PERMISSIONS } from "../../permissions.js";
import type { PlatformCategoriesService } from "./service.js";

/** Staff read the mall taxonomy to place products in it. */
export const platformCategoryRoutes: FastifyPluginAsyncZod<{
  service: PlatformCategoriesService;
}> = async (app, { service }) => {
  app.get(
    "/v1/platform-categories",
    {
      preHandler: app.requirePermission(PERMISSIONS.productManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(z.array(platformCategorySchema)) } },
    },
    async (_request, reply) => {
      reply.ok(await service.list());
    }
  );
};
