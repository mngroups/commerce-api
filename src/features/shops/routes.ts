import { type AuthUser, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf, shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { shopIdParamsSchema } from "../plans/schema.js";
import {
  channelListSchema,
  createdShopSchema,
  createShopBodySchema,
  deletedShopSchema,
  deleteShopBodySchema,
  platformShopSchema,
  sandboxBodySchema,
  settingsPatchSchema,
  shopListQuerySchema,
  shopListSchema,
  shopSettingsSchema,
  shopStatusBodySchema,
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
      schema: { body: createShopBodySchema, response: { 201: envelopeSchema(createdShopSchema) } },
    },
    async (request, reply) => {
      const user = request.user as AuthUser;
      reply.ok(await service.create(request.body, { id: user.id, name: actorNameOf(user) }), {
        code: 201,
        message: "Toko berhasil dibuat",
      });
    }
  );

  app.get(
    "/v1/platform/shops",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        querystring: shopListQuerySchema,
        response: { 200: envelopeSchema(shopListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.list(request.query));
    }
  );

  app.get(
    "/v1/platform/shops/:id",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: { params: shopIdParamsSchema, response: { 200: envelopeSchema(platformShopSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.getPlatform(request.params.id));
    }
  );

  app.put(
    "/v1/platform/shops/:id/status",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        params: shopIdParamsSchema,
        body: shopStatusBodySchema,
        response: { 200: envelopeSchema(platformShopSchema) },
      },
    },
    async (request, reply) => {
      const shop = await service.setStatus(
        request.params.id,
        request.body.status,
        request.user as AuthUser
      );
      reply.ok(shop, {
        message: shop.status === "suspended" ? "Toko dinonaktifkan" : "Toko diaktifkan kembali",
      });
    }
  );

  app.delete(
    "/v1/platform/shops/:id",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        params: shopIdParamsSchema,
        body: deleteShopBodySchema,
        response: { 200: envelopeSchema(deletedShopSchema) },
      },
    },
    async (request, reply) => {
      const { id } = request.user as AuthUser;
      const deleted = await service.deleteShop(
        request.params.id,
        { id },
        request.body.confirm_slug
      );
      reply.ok(deleted, { message: "Toko dihapus" });
    }
  );

  app.put(
    "/v1/platform/shops/:id/sandbox",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        params: shopIdParamsSchema,
        body: sandboxBodySchema,
        response: { 200: envelopeSchema(shopSettingsSchema) },
      },
    },
    async (request, reply) => {
      const shop = await service.setSandbox(request.params.id, request.body.sandbox);
      reply.ok(shop, { message: shop.is_sandbox ? "Mode uji dinyalakan" : "Mode uji dimatikan" });
    }
  );

  app.get(
    "/v1/shop/settings",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage, PERMISSIONS.orderView),
      schema: { response: { 200: envelopeSchema(shopSettingsSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.getSettings(await shopCallerOf(request)));
    }
  );

  app.patch(
    "/v1/shop/settings",
    {
      preHandler: app.requirePermission(PERMISSIONS.settingsManage),
      schema: { body: settingsPatchSchema, response: { 200: envelopeSchema(shopSettingsSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.updateSettings(await shopCallerOf(request), request.body), {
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
      reply.ok(await service.channels(await shopCallerOf(request)));
    }
  );
};
