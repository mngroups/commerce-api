import { type AuthUser, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf, shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { shopIdParamsSchema } from "../plans/schema.js";
import {
  channelListSchema,
  createShopBodySchema,
  pageQuerySchema,
  settingsPatchSchema,
  shopListSchema,
  shopSettingsSchema,
} from "./schema.js";
import type { ShopsService } from "./service.js";

export const shopRoutes: FastifyPluginAsyncZod<{ service: ShopsService }> = async (
  app,
  { service }
) => {
  app.post(
    "/v1/platform/shops",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: { body: createShopBodySchema, response: { 201: envelopeSchema(shopSettingsSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.create(request.body, actorNameOf(request.user as AuthUser)), {
        code: 201,
        message: "Toko berhasil dibuat",
      });
    }
  );

  app.get(
    "/v1/platform/shops",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: { querystring: pageQuerySchema, response: { 200: envelopeSchema(shopListSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.list(request.query));
    }
  );

  app.get(
    "/v1/platform/shops/:id",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: { params: shopIdParamsSchema, response: { 200: envelopeSchema(shopSettingsSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.getPlatform(request.params.id));
    }
  );

  app.get(
    "/v1/shop/settings",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(shopSettingsSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.getSettings(shopCallerOf(request.user)));
    }
  );

  app.patch(
    "/v1/shop/settings",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage),
      schema: { body: settingsPatchSchema, response: { 200: envelopeSchema(shopSettingsSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.updateSettings(shopCallerOf(request.user), request.body), {
        message: "Pengaturan toko disimpan",
      });
    }
  );

  app.get(
    "/v1/shop/channels",
    {
      preHandler: app.requirePermission(PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(channelListSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.channels(shopCallerOf(request.user)));
    }
  );
};
