import type { AuthUser } from "@mono/server-kit";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf, shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  changeSubscriptionBodySchema,
  openShopBodySchema,
  planChangeListSchema,
  planCodeParamsSchema,
  planListSchema,
  planPatchBodySchema,
  planViewSchema,
  publicPlanListSchema,
  shopBrandSchema,
  shopIdParamsSchema,
  shopPlanSchema,
  staffUsageSchema,
  startSubscriptionBodySchema,
  subscriptionViewSchema,
} from "./schema.js";
import type { PlansService, PlatformPlansService } from "./service.js";

/** Plan rows change rarely; the pricing page revalidates hourly on top of this. */
const PUBLIC_CACHE = "public, max-age=300";

export const planRoutes: FastifyPluginAsyncZod<{
  service: PlansService;
  platform: PlatformPlansService;
}> = async (app, { service, platform }) => {
  const operator = { preHandler: app.requirePermission(PERMISSIONS.platformShopManage) };

  // `public` skips the staff JWT hook: the F.Labs pricing page reads this from its server.
  app.get(
    "/v1/public/plans",
    {
      config: { public: true },
      schema: { response: { 200: envelopeSchema(publicPlanListSchema) } },
    },
    async (_request, reply) => {
      reply.header("cache-control", PUBLIC_CACHE);
      reply.ok(await platform.listPublic());
    }
  );

  const planManager = { preHandler: app.requirePermission(PERMISSIONS.platformPlanManage) };

  // Also read by whoever changes a shop's plan.
  app.get(
    "/v1/platform/plans",
    {
      preHandler: app.requirePermission(
        PERMISSIONS.platformShopManage,
        PERMISSIONS.platformPlanManage
      ),
      schema: { response: { 200: envelopeSchema(planListSchema) } },
    },
    async (_request, reply) => {
      reply.ok(await platform.listPlans());
    }
  );

  app.get(
    "/v1/platform/plans/:code",
    {
      ...planManager,
      schema: {
        params: planCodeParamsSchema,
        response: { 200: envelopeSchema(planViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await platform.getPlan(request.params.code));
    }
  );

  app.get(
    "/v1/platform/plans/:code/changes",
    {
      ...planManager,
      schema: {
        params: planCodeParamsSchema,
        response: { 200: envelopeSchema(planChangeListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await platform.planChanges(request.params.code));
    }
  );

  app.patch(
    "/v1/platform/plans/:code",
    {
      ...planManager,
      schema: {
        params: planCodeParamsSchema,
        body: planPatchBodySchema,
        response: { 200: envelopeSchema(planViewSchema) },
      },
    },
    async (request, reply) => {
      const view = await platform.updatePlan(
        request.params.code,
        request.body,
        actorNameOf(request.user as AuthUser)
      );
      reply.ok(view, { message: "Paket disimpan" });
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

  app.post(
    "/v1/platform/shops/:id/open",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        body: openShopBodySchema,
        response: { 200: envelopeSchema(subscriptionViewSchema) },
      },
    },
    async (request, reply) => {
      const view = await platform.open(
        request.params.id,
        request.body,
        actorNameOf(request.user as AuthUser)
      );
      reply.ok(view, { message: "Toko dibuka" });
    }
  );

  app.get(
    "/v1/shop/plan",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(shopPlanSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.shopPlan(await shopCallerOf(request)));
    }
  );

  // Every signed-in member sees the panel, so no permission is needed.
  app.get(
    "/v1/shop/brand",
    { schema: { response: { 200: envelopeSchema(shopBrandSchema) } } },
    async (request, reply) => {
      reply.ok(await service.brand(await shopCallerOf(request)));
    }
  );

  app.get(
    "/v1/shop/plan/staff",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(staffUsageSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.staffUsage(await shopCallerOf(request)));
    }
  );
};
