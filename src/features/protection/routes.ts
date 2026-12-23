import { type AuthUser, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { shopIdParamsSchema } from "../plans/schema.js";
import { protectionActionBodySchema, protectionViewSchema } from "./schema.js";
import { MESSAGES_PROTECTION, type ProtectionService } from "./service.js";

export const protectionRoutes: FastifyPluginAsyncZod<{ service: ProtectionService }> = async (
  app,
  { service }
) => {
  const operator = { preHandler: app.requirePermission(PERMISSIONS.platformShopManage) };

  app.get(
    "/v1/platform/shops/:id/protection",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        response: { 200: envelopeSchema(protectionViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.view(request.params.id));
    }
  );

  app.post(
    "/v1/platform/shops/:id/protection",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        body: protectionActionBodySchema,
        response: { 200: envelopeSchema(protectionViewSchema) },
      },
    },
    async (request, reply) => {
      const view = await service.act(
        request.params.id,
        request.body,
        actorNameOf(request.user as AuthUser)
      );
      reply.ok(view, { message: MESSAGES_PROTECTION[request.body.action] });
    }
  );
};
