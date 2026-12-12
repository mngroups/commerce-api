import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { shopPlanSchema } from "./schema.js";
import type { PlansService } from "./service.js";

export const planRoutes: FastifyPluginAsyncZod<{ service: PlansService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/shop/plan",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(shopPlanSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.shopPlan(shopCallerOf(request.user)));
    }
  );
};
