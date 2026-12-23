import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { dashboardSchema } from "./schema.js";
import type { DashboardService } from "./service.js";

export const dashboardRoutes: FastifyPluginAsyncZod<{ service: DashboardService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/dashboard",
    {
      preHandler: app.requirePermission(PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(dashboardSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.summary(await shopCallerOf(request)));
    }
  );
};
