import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  adjustBodySchema,
  levelQuerySchema,
  movementListSchema,
  movementQuerySchema,
  stockLevelListSchema,
  variantStockSchema,
} from "./schema.js";
import type { StockService } from "./service.js";

export const stockRoutes: FastifyPluginAsyncZod<{ service: StockService }> = async (
  app,
  { service }
) => {
  app.post(
    "/v1/stock/adjust",
    {
      preHandler: app.requirePermission(PERMISSIONS.productManage),
      schema: { body: adjustBodySchema, response: { 200: envelopeSchema(variantStockSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.adjust(await shopCallerOf(request), request.body), {
        message: "Stok diperbarui",
      });
    }
  );

  app.get(
    "/v1/stock/levels",
    {
      preHandler: app.requirePermission(PERMISSIONS.productManage),
      schema: {
        querystring: levelQuerySchema,
        response: { 200: envelopeSchema(stockLevelListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.levels(await shopCallerOf(request), request.query));
    }
  );

  app.get(
    "/v1/stock/movements",
    {
      preHandler: app.requirePermission(PERMISSIONS.productManage),
      schema: {
        querystring: movementQuerySchema,
        response: { 200: envelopeSchema(movementListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.movements(await shopCallerOf(request), request.query));
    }
  );
};
