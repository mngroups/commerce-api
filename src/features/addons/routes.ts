import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  addonBodySchema,
  addonListSchema,
  addonPatchSchema,
  addonViewSchema,
  buyBodySchema,
  cancelBodySchema,
  catalogSchema,
  codeParamsSchema,
  idParamsSchema,
  noteBodySchema,
  operatorPurchaseListSchema,
  operatorPurchaseViewSchema,
  operatorQuerySchema,
  pageQuerySchema,
  purchaseListSchema,
  purchaseViewSchema,
} from "./schema.js";
import type { AddonsService } from "./service.js";

export const addonRoutes: FastifyPluginAsyncZod<{ service: AddonsService }> = async (
  app,
  { service }
) => {
  const seller = { preHandler: app.requirePermission(PERMISSIONS.addonManage) };
  const operator = { preHandler: app.requirePermission(PERMISSIONS.platformAddonManage) };
  const purchase = { 200: envelopeSchema(purchaseViewSchema) };

  app.get(
    "/v1/shop/addons",
    { ...seller, schema: { response: { 200: envelopeSchema(catalogSchema) } } },
    async (request, reply) => {
      reply.ok(await service.catalog(await shopCallerOf(request)));
    }
  );

  app.get(
    "/v1/shop/addons/:code",
    {
      ...seller,
      schema: { params: codeParamsSchema, response: { 200: envelopeSchema(addonViewSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.addon(request.params.code));
    }
  );

  app.post(
    "/v1/shop/addons/:code/purchases",
    { ...seller, schema: { params: codeParamsSchema, body: buyBodySchema, response: purchase } },
    async (request, reply) => {
      reply.ok(
        await service.buy(await shopCallerOf(request), request.params.code, request.body.answers)
      );
    }
  );

  app.get(
    "/v1/shop/addon-purchases",
    {
      ...seller,
      schema: {
        querystring: pageQuerySchema,
        response: { 200: envelopeSchema(purchaseListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.purchases(await shopCallerOf(request), request.query));
    }
  );

  app.get(
    "/v1/shop/addon-purchases/:id",
    { ...seller, schema: { params: idParamsSchema, response: purchase } },
    async (request, reply) => {
      reply.ok(await service.purchase(await shopCallerOf(request), request.params.id));
    }
  );

  app.post(
    "/v1/shop/addon-purchases/:id/pay",
    { ...seller, schema: { params: idParamsSchema, response: purchase } },
    async (request, reply) => {
      reply.ok(await service.pay(await shopCallerOf(request), request.params.id));
    }
  );

  app.post(
    "/v1/shop/addon-purchases/:id/cancel",
    { ...seller, schema: { params: idParamsSchema, response: purchase } },
    async (request, reply) => {
      reply.ok(await service.cancel(await shopCallerOf(request), request.params.id));
    }
  );

  app.get(
    "/v1/platform/addons",
    { ...operator, schema: { response: { 200: envelopeSchema(addonListSchema) } } },
    async (_request, reply) => {
      reply.ok(await service.allAddons());
    }
  );

  app.post(
    "/v1/platform/addons",
    {
      ...operator,
      schema: { body: addonBodySchema, response: { 200: envelopeSchema(addonViewSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.createAddon(request.body));
    }
  );

  app.patch(
    "/v1/platform/addons/:id",
    {
      ...operator,
      schema: {
        params: idParamsSchema,
        body: addonPatchSchema,
        response: { 200: envelopeSchema(addonViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.updateAddon(request.params.id, request.body));
    }
  );

  const opPurchase = { 200: envelopeSchema(operatorPurchaseViewSchema) };

  app.get(
    "/v1/platform/addon-purchases",
    {
      ...operator,
      schema: {
        querystring: operatorQuerySchema,
        response: { 200: envelopeSchema(operatorPurchaseListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.queue(request.query));
    }
  );

  app.get(
    "/v1/platform/addon-purchases/:id",
    { ...operator, schema: { params: idParamsSchema, response: opPurchase } },
    async (request, reply) => {
      reply.ok(await service.operatorPurchase(request.params.id));
    }
  );

  app.post(
    "/v1/platform/addon-purchases/:id/start",
    { ...operator, schema: { params: idParamsSchema, response: opPurchase } },
    async (request, reply) => {
      reply.ok(await service.start(request.params.id));
    }
  );

  app.post(
    "/v1/platform/addon-purchases/:id/done",
    { ...operator, schema: { params: idParamsSchema, response: opPurchase } },
    async (request, reply) => {
      reply.ok(await service.done(request.params.id));
    }
  );

  app.post(
    "/v1/platform/addon-purchases/:id/cancel",
    {
      ...operator,
      schema: { params: idParamsSchema, body: cancelBodySchema, response: opPurchase },
    },
    async (request, reply) => {
      reply.ok(await service.cancelByOperator(request.params.id, request.body.reason));
    }
  );

  app.put(
    "/v1/platform/addon-purchases/:id/note",
    { ...operator, schema: { params: idParamsSchema, body: noteBodySchema, response: opPurchase } },
    async (request, reply) => {
      reply.ok(await service.setNote(request.params.id, request.body.note));
    }
  );
};
