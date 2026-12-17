import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  cancelBodySchema,
  orderDetailSchema,
  orderIdParamsSchema,
  orderListQuerySchema,
  orderListSchema,
  shipBodySchema,
  statusTokenSchema,
} from "./schema.js";
import type { SellerOrdersService } from "./service.js";

export const sellerOrderRoutes: FastifyPluginAsyncZod<{ service: SellerOrdersService }> = async (
  app,
  { service }
) => {
  const view = app.requirePermission(PERMISSIONS.orderView);
  const manage = app.requirePermission(PERMISSIONS.orderManage);
  const detail = { 200: envelopeSchema(orderDetailSchema) };

  app.get(
    "/v1/orders",
    {
      preHandler: view,
      schema: {
        querystring: orderListQuerySchema,
        response: { 200: envelopeSchema(orderListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.list(shopCallerOf(request.user), request.query));
    }
  );

  app.get(
    "/v1/orders/:id",
    { preHandler: view, schema: { params: orderIdParamsSchema, response: detail } },
    async (request, reply) => {
      reply.ok(await service.get(shopCallerOf(request.user), request.params.id));
    }
  );

  app.post(
    "/v1/orders/:id/confirm-payment",
    { preHandler: manage, schema: { params: orderIdParamsSchema, response: detail } },
    async (request, reply) => {
      reply.ok(await service.confirmPayment(shopCallerOf(request.user), request.params.id), {
        message: "Pembayaran dikonfirmasi",
      });
    }
  );

  app.post(
    "/v1/orders/:id/payment/check",
    { preHandler: manage, schema: { params: orderIdParamsSchema, response: detail } },
    async (request, reply) => {
      reply.ok(await service.checkPayment(shopCallerOf(request.user), request.params.id));
    }
  );

  app.post(
    "/v1/orders/:id/accept",
    { preHandler: manage, schema: { params: orderIdParamsSchema, response: detail } },
    async (request, reply) => {
      reply.ok(await service.accept(shopCallerOf(request.user), request.params.id), {
        message: "Pesanan diterima",
      });
    }
  );

  app.post(
    "/v1/orders/:id/ship",
    {
      preHandler: manage,
      schema: { params: orderIdParamsSchema, body: shipBodySchema, response: detail },
    },
    async (request, reply) => {
      reply.ok(await service.ship(shopCallerOf(request.user), request.params.id, request.body), {
        message: "Pesanan dikirim",
      });
    }
  );

  app.post(
    "/v1/orders/:id/complete",
    { preHandler: manage, schema: { params: orderIdParamsSchema, response: detail } },
    async (request, reply) => {
      reply.ok(await service.complete(shopCallerOf(request.user), request.params.id), {
        message: "Pesanan selesai",
      });
    }
  );

  app.post(
    "/v1/orders/:id/received",
    { preHandler: manage, schema: { params: orderIdParamsSchema, response: detail } },
    async (request, reply) => {
      reply.ok(await service.receive(shopCallerOf(request.user), request.params.id), {
        message: "Barang diterima kembali",
      });
    }
  );

  app.post(
    "/v1/orders/:id/refund",
    { preHandler: manage, schema: { params: orderIdParamsSchema, response: detail } },
    async (request, reply) => {
      reply.ok(await service.refund(shopCallerOf(request.user), request.params.id), {
        message: "Dana dikembalikan",
      });
    }
  );

  app.post(
    "/v1/orders/:id/cancel",
    {
      preHandler: manage,
      schema: { params: orderIdParamsSchema, body: cancelBodySchema, response: detail },
    },
    async (request, reply) => {
      reply.ok(await service.cancel(shopCallerOf(request.user), request.params.id, request.body), {
        message: "Pesanan dibatalkan",
      });
    }
  );

  app.post(
    "/v1/orders/:id/status-token/rotate",
    {
      preHandler: manage,
      schema: { params: orderIdParamsSchema, response: { 200: envelopeSchema(statusTokenSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.rotateStatusToken(shopCallerOf(request.user), request.params.id));
    }
  );
};
