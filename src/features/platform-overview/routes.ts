import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { PERMISSIONS } from "../../permissions.js";
import { platformOverviewSchema } from "./schema.js";
import type { PlatformOverviewService } from "./service.js";

export const platformOverviewRoutes: FastifyPluginAsyncZod<{
  service: PlatformOverviewService;
}> = async (app, { service }) => {
  app.get(
    "/v1/platform/overview",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: { response: { 200: envelopeSchema(platformOverviewSchema) } },
    },
    async (_request, reply) => {
      reply.ok(await service.get());
    }
  );
};
