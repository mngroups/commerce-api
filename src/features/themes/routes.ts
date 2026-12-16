import { type AuthUser, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { previewTokenSchema } from "../storefront/schema.js";
import {
  checkThemeBodySchema,
  platformThemeDetailSchema,
  platformThemeListSchema,
  savedThemeSchema,
  saveThemeBodySchema,
  themeCheckSchema,
  themeParamsSchema,
  themePreviewBodySchema,
  themeShopParamsSchema,
} from "./schema.js";
import type { PlatformThemesService } from "./service.js";

/** MN operators: import custom themes, preview them on a store, open or close them for shops. */
export const platformThemeRoutes: FastifyPluginAsyncZod<{
  service: PlatformThemesService;
}> = async (app, { service }) => {
  const operator = { preHandler: app.requirePermission(PERMISSIONS.platformShopManage) };
  const detail200 = { 200: envelopeSchema(platformThemeDetailSchema) };

  app.get(
    "/v1/platform/themes",
    { ...operator, schema: { response: { 200: envelopeSchema(platformThemeListSchema) } } },
    async (_request, reply) => {
      reply.ok({ items: await service.list() });
    }
  );

  app.get(
    "/v1/platform/themes/:id",
    { ...operator, schema: { params: themeParamsSchema, response: detail200 } },
    async (request, reply) => {
      reply.ok(await service.detail(request.params.id));
    }
  );

  app.post(
    "/v1/platform/themes/check",
    {
      ...operator,
      schema: {
        body: checkThemeBodySchema,
        response: { 200: envelopeSchema(themeCheckSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.check(request.body.manifest));
    }
  );

  app.post(
    "/v1/platform/themes",
    {
      ...operator,
      schema: { body: saveThemeBodySchema, response: { 201: envelopeSchema(savedThemeSchema) } },
    },
    async (request, reply) => {
      const { manifest, base_version } = request.body;
      const actor = actorNameOf(request.user as AuthUser);
      reply.ok(await service.save(manifest, base_version, actor), {
        code: 201,
        message: "Tema disimpan",
      });
    }
  );

  app.post(
    "/v1/platform/themes/preview-token",
    {
      ...operator,
      schema: {
        body: themePreviewBodySchema,
        response: { 200: envelopeSchema(previewTokenSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.previewToken(request.body));
    }
  );

  app.put(
    "/v1/platform/themes/:id/shops/:shopId",
    { ...operator, schema: { params: themeShopParamsSchema, response: detail200 } },
    async (request, reply) => {
      const { id, shopId } = request.params;
      reply.ok(await service.grant(id, shopId, actorNameOf(request.user as AuthUser)), {
        message: "Akses tema diberikan",
      });
    }
  );

  app.delete(
    "/v1/platform/themes/:id/shops/:shopId",
    { ...operator, schema: { params: themeShopParamsSchema, response: detail200 } },
    async (request, reply) => {
      const { id, shopId } = request.params;
      reply.ok(await service.revoke(id, shopId, actorNameOf(request.user as AuthUser)), {
        message: "Akses tema dicabut",
      });
    }
  );
};
