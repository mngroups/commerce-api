import { type AuthUser, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { actorNameOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { shopIdParamsSchema } from "../plans/schema.js";
import { pageQuerySchema } from "../shops/schema.js";
import {
  operatorRefundListSchema,
  protectionActionBodySchema,
  protectionViewSchema,
  refundParamsSchema,
  refundSettleBodySchema,
} from "./schema.js";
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

  app.get(
    "/v1/platform/shops/:id/refunds",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        querystring: pageQuerySchema,
        response: { 200: envelopeSchema(operatorRefundListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.refunds(request.params.id, request.query));
    }
  );

  app.post(
    "/v1/platform/refunds/:id/retry",
    {
      ...operator,
      schema: { params: refundParamsSchema, response: { 200: envelopeSchema(z.null()) } },
    },
    async (request, reply) => {
      await service.retryRefund(request.params.id);
      reply.ok(null, { message: MESSAGES_PROTECTION.retry });
    }
  );

  app.post(
    "/v1/platform/refunds/:id/settle",
    {
      ...operator,
      schema: {
        params: refundParamsSchema,
        body: refundSettleBodySchema,
        response: { 200: envelopeSchema(z.null()) },
      },
    },
    async (request, reply) => {
      await service.settleRefund(
        request.params.id,
        actorNameOf(request.user as AuthUser),
        request.body.note
      );
      reply.ok(null, { message: MESSAGES_PROTECTION.settle });
    }
  );
};
