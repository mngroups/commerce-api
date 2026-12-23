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
  catalogSchema,
  codeParamsSchema,
  idParamsSchema,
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
      reply.ok(await service.catalog(shopCallerOf(request.user)));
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
        await service.buy(shopCallerOf(request.user), request.params.code, request.body.answers)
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
      reply.ok(await service.purchases(shopCallerOf(request.user), request.query));
    }
  );

  app.get(
    "/v1/shop/addon-purchases/:id",
    { ...seller, schema: { params: idParamsSchema, response: purchase } },
    async (request, reply) => {
      reply.ok(await service.purchase(shopCallerOf(request.user), request.params.id));
    }
  );

  app.post(
    "/v1/shop/addon-purchases/:id/pay",
    { ...seller, schema: { params: idParamsSchema, response: purchase } },
    async (request, reply) => {
      reply.ok(await service.pay(shopCallerOf(request.user), request.params.id));
    }
  );

  app.post(
    "/v1/shop/addon-purchases/:id/cancel",
    { ...seller, schema: { params: idParamsSchema, response: purchase } },
    async (request, reply) => {
      reply.ok(await service.cancel(shopCallerOf(request.user), request.params.id));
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
};
