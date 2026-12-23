import { storefrontConfigSchema } from "@mono/commerce";
import type { AuthUser } from "@mono/server-kit";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf, shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { previewTokenSchema, storefrontSellerViewSchema } from "./schema.js";
import type { StorefrontService } from "./service.js";

/** Seller routes for the shop's storefront look: read, save the draft, publish. */
export const storefrontRoutes: FastifyPluginAsyncZod<{ service: StorefrontService }> = async (
  app,
  { service }
) => {
  const settings = { preHandler: app.requirePermission(PERMISSIONS.settingsManage) };
  const view200 = { 200: envelopeSchema(storefrontSellerViewSchema) };

  app.get(
    "/v1/storefront/config",
    { ...settings, schema: { response: view200 } },
    async (request, reply) => {
      reply.ok(await service.get(await shopCallerOf(request)));
    }
  );

  app.put(
    "/v1/storefront/config",
    { ...settings, schema: { body: storefrontConfigSchema, response: view200 } },
    async (request, reply) => {
      const view = await service.saveDraft(
        await shopCallerOf(request),
        request.body,
        actorNameOf(request.user as AuthUser)
      );
      reply.ok(view, { message: "Draf disimpan" });
    }
  );

  app.post(
    "/v1/storefront/config/publish",
    { ...settings, schema: { response: view200 } },
    async (request, reply) => {
      const view = await service.publish(
        await shopCallerOf(request),
        actorNameOf(request.user as AuthUser)
      );
      reply.ok(view, { message: "Tampilan toko diterbitkan" });
    }
  );

  app.post(
    "/v1/storefront/preview-token",
    { ...settings, schema: { response: { 200: envelopeSchema(previewTokenSchema) } } },
    async (request, reply) => {
      reply.ok(service.previewToken(await shopCallerOf(request)));
    }
  );
};
