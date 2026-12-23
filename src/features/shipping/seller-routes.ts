import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  connectShippingBodySchema,
  shippingSettingsSchema,
  tryCourierBodySchema,
  tryCourierResultSchema,
  updateShippingBodySchema,
} from "./schema.js";
import type { ShippingAccountService } from "./seller-service.js";

const PATH = "/v1/shop/shipping-account";

/** Seller API: the shop's own courier account. The API key is write-only. */
export const shippingAccountRoutes: FastifyPluginAsyncZod<{
  service: ShippingAccountService;
  publicApiUrl?: string;
}> = async (app, { service, publicApiUrl }) => {
  const manage = app.requirePermission(PERMISSIONS.settingsManage);
  const response = { 200: envelopeSchema(shippingSettingsSchema) };
  /** Where Biteship can reach this API; the request's own origin when unset. */
  const baseOf = (request: FastifyRequest) =>
    publicApiUrl ?? `${request.protocol}://${request.host}`;

  app.get(PATH, { preHandler: manage, schema: { response } }, async (request, reply) => {
    reply.ok(await service.get(await shopCallerOf(request), baseOf(request)));
  });

  app.put(
    PATH,
    { preHandler: manage, schema: { body: connectShippingBodySchema, response } },
    async (request, reply) => {
      reply.ok(await service.connect(await shopCallerOf(request), request.body, baseOf(request)), {
        message: "Biteship terhubung",
      });
    }
  );

  app.patch(
    PATH,
    { preHandler: manage, schema: { body: updateShippingBodySchema, response } },
    async (request, reply) => {
      reply.ok(await service.update(await shopCallerOf(request), request.body, baseOf(request)), {
        message: "Pengiriman disimpan",
      });
    }
  );

  app.delete(PATH, { preHandler: manage, schema: { response } }, async (request, reply) => {
    reply.ok(await service.disconnect(await shopCallerOf(request), baseOf(request)), {
      message: "Biteship diputuskan",
    });
  });

  app.post(
    `${PATH}/check`,
    { preHandler: manage, schema: { response } },
    async (request, reply) => {
      reply.ok(await service.check(await shopCallerOf(request), baseOf(request)));
    }
  );

  app.post(
    `${PATH}/quota-check`,
    { preHandler: manage, schema: { response } },
    async (request, reply) => {
      reply.ok(await service.checkQuota(await shopCallerOf(request), baseOf(request)));
    }
  );

  app.post(
    `${PATH}/try`,
    {
      preHandler: manage,
      schema: {
        body: tryCourierBodySchema,
        response: { 200: envelopeSchema(tryCourierResultSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.trial(await shopCallerOf(request), request.body));
    }
  );
};
