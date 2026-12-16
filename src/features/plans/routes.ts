import type { AuthUser } from "@mono/server-kit";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf, shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  changeSubscriptionBodySchema,
  planListSchema,
  shopBrandSchema,
  shopIdParamsSchema,
  shopPlanSchema,
  staffUsageSchema,
  startSubscriptionBodySchema,
  subscriptionViewSchema,
} from "./schema.js";
import type { PlansService, PlatformPlansService } from "./service.js";

export const planRoutes: FastifyPluginAsyncZod<{
  service: PlansService;
  platform: PlatformPlansService;
}> = async (app, { service, platform }) => {
  const operator = { preHandler: app.requirePermission(PERMISSIONS.platformShopManage) };

  app.get(
    "/v1/platform/plans",
    { ...operator, schema: { response: { 200: envelopeSchema(planListSchema) } } },
    async (_request, reply) => {
      reply.ok(await platform.listPlans());
    }
  );

  app.get(
    "/v1/platform/shops/:id/subscription",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        response: { 200: envelopeSchema(subscriptionViewSchema.nullable()) },
      },
    },
    async (request, reply) => {
      reply.ok(await platform.getSubscription(request.params.id));
    }
  );

  app.post(
    "/v1/platform/shops/:id/subscription",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        body: startSubscriptionBodySchema,
        response: { 201: envelopeSchema(subscriptionViewSchema) },
      },
    },
    async (request, reply) => {
      const view = await platform.start(
        request.params.id,
        request.body,
        actorNameOf(request.user as AuthUser)
      );
      reply.ok(view, { code: 201, message: "Paket toko disimpan" });
    }
  );

  app.patch(
    "/v1/platform/shops/:id/subscription",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        body: changeSubscriptionBodySchema,
        response: { 200: envelopeSchema(subscriptionViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await platform.change(request.params.id, request.body), {
        message: "Paket toko disimpan",
      });
    }
  );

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

  // Every signed-in member sees the panel, so no permission is needed.
  app.get(
    "/v1/shop/brand",
    { schema: { response: { 200: envelopeSchema(shopBrandSchema) } } },
    async (request, reply) => {
      reply.ok(await service.brand(shopCallerOf(request.user)));
    }
  );

  app.get(
    "/v1/shop/plan/staff",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(staffUsageSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.staffUsage(shopCallerOf(request.user)));
    }
  );
};
