import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { orderDetailSchema, orderIdParamsSchema } from "../seller-orders/schema.js";
import type { SellerOrdersService } from "../seller-orders/service.js";
import type { BookingService } from "./booking.js";
import {
  linkCourierBodySchema,
  orderRatesSchema,
  serviceChoiceSchema,
  shippingLabelSchema,
} from "./schema.js";
import { toRateView } from "./seller-service.js";

const PATH = "/v1/orders/:id/courier";

/** Seller API: the courier of one order. Same permission as shipping it by hand. */
export const orderCourierRoutes: FastifyPluginAsyncZod<{
  booking: BookingService;
  orders: SellerOrdersService;
}> = async (app, { booking, orders }) => {
  const manage = app.requirePermission(PERMISSIONS.orderManage);
  const params = orderIdParamsSchema;
  const response = { 200: envelopeSchema(orderDetailSchema) };

  app.get(
    `${PATH}/rates`,
    {
      preHandler: manage,
      schema: { params, response: { 200: envelopeSchema(orderRatesSchema) } },
    },
    async (request, reply) => {
      const { rates, order, pickup } = await booking.rates(
        await shopCallerOf(request),
        request.params.id
      );
      const { courierCode, serviceCode } = order;
      reply.ok({
        rates: rates.map(toRateView),
        chosen:
          courierCode && serviceCode
            ? { courier_code: courierCode, service_code: serviceCode }
            : null,
        pickup,
      });
    }
  );

  app.post(
    PATH,
    { preHandler: manage, schema: { params, body: serviceChoiceSchema, response } },
    async (request, reply) => {
      const caller = await shopCallerOf(request);
      const { id } = request.params;
      await booking.book(caller, id, {
        courierCode: request.body.courier_code,
        serviceCode: request.body.service_code,
      });
      const order = await orders.get(caller, id);
      reply.ok(order, {
        message:
          order.courier?.status === "booking" ? "Jawaban Biteship belum diterima" : "Kurir dipesan",
      });
    }
  );

  app.delete(PATH, { preHandler: manage, schema: { params, response } }, async (request, reply) => {
    const caller = await shopCallerOf(request);
    await booking.cancel(caller, request.params.id);
    reply.ok(await orders.get(caller, request.params.id), { message: "Kurir dibatalkan" });
  });

  app.post(
    `${PATH}/link`,
    { preHandler: manage, schema: { params, body: linkCourierBodySchema, response } },
    async (request, reply) => {
      const caller = await shopCallerOf(request);
      await booking.link(caller, request.params.id, request.body.external_id);
      reply.ok(await orders.get(caller, request.params.id), { message: "Kurir ditemukan" });
    }
  );

  // Printing is part of packing: anyone who may view the order may print its label.
  app.get(
    `${PATH}/label`,
    {
      preHandler: app.requirePermission(PERMISSIONS.orderView),
      schema: { params, response: { 200: envelopeSchema(shippingLabelSchema) } },
    },
    async (request, reply) => {
      reply.ok(await booking.label(await shopCallerOf(request), request.params.id));
    }
  );

  app.post(
    `${PATH}/check`,
    { preHandler: manage, schema: { params, response } },
    async (request, reply) => {
      const caller = await shopCallerOf(request);
      await booking.check(caller, request.params.id);
      reply.ok(await orders.get(caller, request.params.id));
    }
  );
};
