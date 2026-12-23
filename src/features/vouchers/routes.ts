import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { pageQuerySchema } from "../shops/schema.js";
import {
  voucherCheckInputSchema,
  voucherCheckSchema,
  voucherIdParamsSchema,
  voucherInputSchema,
  voucherListSchema,
  voucherPatchSchema,
  voucherSchema,
} from "./schema.js";
import type { VouchersService } from "./service.js";

/** Seller back-office: `/v1/vouchers`. */
export const voucherRoutes: FastifyPluginAsyncZod<{ service: VouchersService }> = async (
  app,
  { service }
) => {
  const guard = app.requirePermission(PERMISSIONS.voucherManage);

  app.get(
    "/v1/vouchers",
    {
      preHandler: guard,
      schema: {
        querystring: pageQuerySchema,
        response: { 200: envelopeSchema(voucherListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.list(await shopCallerOf(request), request.query));
    }
  );

  app.post(
    "/v1/vouchers",
    {
      preHandler: guard,
      schema: { body: voucherInputSchema, response: { 201: envelopeSchema(voucherSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.create(await shopCallerOf(request), request.body), {
        code: 201,
        message: "Voucher dibuat",
      });
    }
  );

  app.get(
    "/v1/vouchers/:id",
    {
      preHandler: guard,
      schema: { params: voucherIdParamsSchema, response: { 200: envelopeSchema(voucherSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.get(await shopCallerOf(request), request.params.id));
    }
  );

  app.patch(
    "/v1/vouchers/:id",
    {
      preHandler: guard,
      schema: {
        params: voucherIdParamsSchema,
        body: voucherPatchSchema,
        response: { 200: envelopeSchema(voucherSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.update(await shopCallerOf(request), request.params.id, request.body), {
        message: "Voucher disimpan",
      });
    }
  );
};

/** Store API (inside the `/store/v1` scope). */
export const storeVoucherRoutes: FastifyPluginAsyncZod<{ service: VouchersService }> = async (
  app,
  { service }
) => {
  app.post(
    "/vouchers/check",
    {
      schema: {
        body: voucherCheckInputSchema,
        response: { 200: envelopeSchema(voucherCheckSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.check(request.body));
    }
  );
};
