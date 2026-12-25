import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { PERMISSIONS } from "../../permissions.js";
import { platformOrgListSchema } from "./schema.js";
import type { PlatformOrgsService } from "./service.js";

/** The operator picks the org that owns a new shop. */
export const platformOrgRoutes: FastifyPluginAsyncZod<{ service: PlatformOrgsService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/platform/orgs",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: { response: { 200: envelopeSchema(platformOrgListSchema) } },
    },
    async (_request, reply) => {
      reply.ok(await service.list());
    }
  );
};
