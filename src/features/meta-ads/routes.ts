import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  completeBodySchema,
  completeResultSchema,
  metaAdAccountSchema,
  metaCallbackQuerySchema,
  metaConnectSchema,
  metaStatusSchema,
  pickAccountBodySchema,
} from "./schema.js";
import type { MetaAdsService } from "./service.js";

/**
 * Connecting a Meta ad account. The Meta app's "Valid OAuth Redirect URI" is
 * `${PUBLIC_API_URL}/v1/ads/meta/callback`.
 */
export const metaAdsRoutes: FastifyPluginAsyncZod<{ service: MetaAdsService }> = async (
  app,
  { service }
) => {
  const view = { preHandler: app.requirePermission(PERMISSIONS.orderView) };
  const manage = { preHandler: app.requirePermission(PERMISSIONS.settingsManage) };

  app.get(
    "/v1/ads/meta",
    { ...view, schema: { response: { 200: envelopeSchema(metaStatusSchema) } } },
    async (request, reply) => {
      reply.ok(await service.status(await shopCallerOf(request)));
    }
  );

  app.post(
    "/v1/ads/meta/connect",
    { ...manage, schema: { response: { 200: envelopeSchema(metaConnectSchema) } } },
    async (request, reply) => {
      reply.ok(await service.connect(await shopCallerOf(request)));
    }
  );

  // Public: Meta redirects the seller's browser here. The signed `state` carries the shop.
  app.get(
    "/v1/ads/meta/callback",
    {
      config: { public: true, rateLimit: false },
      schema: { hide: true, querystring: metaCallbackQuerySchema, response: { 302: z.null() } },
    },
    async (request, reply) => {
      return reply.redirect(service.callbackRedirect(request.query), 302);
    }
  );

  app.post(
    "/v1/ads/meta/complete",
    {
      ...manage,
      schema: { body: completeBodySchema, response: { 200: envelopeSchema(completeResultSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.complete(await shopCallerOf(request), request.body));
    }
  );

  app.get(
    "/v1/ads/meta/accounts",
    { ...manage, schema: { response: { 200: envelopeSchema(z.array(metaAdAccountSchema)) } } },
    async (request, reply) => {
      reply.ok(await service.accounts(await shopCallerOf(request)));
    }
  );

  app.put(
    "/v1/ads/meta/account",
    {
      ...manage,
      schema: { body: pickAccountBodySchema, response: { 200: envelopeSchema(metaStatusSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.pickAccount(await shopCallerOf(request), request.body.ad_account_id));
    }
  );

  app.delete(
    "/v1/ads/meta",
    { ...manage, schema: { response: { 200: envelopeSchema(metaStatusSchema) } } },
    async (request, reply) => {
      reply.ok(await service.disconnect(await shopCallerOf(request)));
    }
  );
};
