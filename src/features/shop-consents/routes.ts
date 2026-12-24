import { refundConsentViewSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { consentBodySchema } from "./schema.js";
import { type ConsentService, MESSAGES_CONSENT } from "./service.js";

export const consentRoutes: FastifyPluginAsyncZod<{ service: ConsentService }> = async (
  app,
  { service }
) => {
  const manage = { preHandler: app.requirePermission(PERMISSIONS.settingsManage) };

  app.get(
    "/v1/shop/refund-consent",
    { ...manage, schema: { response: { 200: envelopeSchema(refundConsentViewSchema) } } },
    async (request, reply) => {
      reply.ok(await service.get(await shopCallerOf(request)));
    }
  );

  app.post(
    "/v1/shop/refund-consent",
    {
      ...manage,
      schema: {
        body: consentBodySchema,
        response: { 201: envelopeSchema(refundConsentViewSchema) },
      },
    },
    async (request, reply) => {
      const view = await service.accept(await shopCallerOf(request), request.body.version);
      reply.ok(view, { code: 201, message: MESSAGES_CONSENT.accepted });
    }
  );

  app.delete(
    "/v1/shop/refund-consent",
    { ...manage, schema: { response: { 204: z.null() } } },
    async (request, reply) => {
      await service.withdraw(await shopCallerOf(request));
      reply.code(204).send(null);
    }
  );
};
