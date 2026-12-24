import { Readable } from "node:stream";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  customerDetailSchema,
  customerListQuerySchema,
  customerListSchema,
  customerParamsSchema,
  customerPatchSchema,
} from "./schema.js";
import type { CustomersService } from "./service.js";

export const customerRoutes: FastifyPluginAsyncZod<{ service: CustomersService }> = async (
  app,
  { service }
) => {
  const view = app.requirePermission(PERMISSIONS.customerView);

  app.get(
    "/v1/customers",
    {
      preHandler: view,
      schema: {
        querystring: customerListQuerySchema,
        response: { 200: envelopeSchema(customerListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.list(await shopCallerOf(request), request.query));
    }
  );

  // Not enveloped: a CSV stream. The schema documents it; streams skip the serializer.
  app.get(
    "/v1/customers/export",
    {
      preHandler: app.requirePermission(PERMISSIONS.customerExport),
      schema: { response: { 200: z.string() } },
    },
    async (request, reply) => {
      const caller = await shopCallerOf(request);
      await service.assertCanExport(caller);
      // A stream from an async handler: `return reply` so Fastify waits for it to finish.
      return (
        reply
          .header("content-type", "text/csv; charset=utf-8")
          .header("content-disposition", 'attachment; filename="pelanggan.csv"')
          // The declared `z.string()` types `send`; a stream is sent as-is, unserialized.
          .send(Readable.from(service.exportCsv(caller)) as unknown as string)
      );
    }
  );

  app.get(
    "/v1/customers/:buyerId",
    {
      preHandler: view,
      schema: {
        params: customerParamsSchema,
        response: { 200: envelopeSchema(customerDetailSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.get(await shopCallerOf(request), request.params.buyerId));
    }
  );

  app.patch(
    "/v1/customers/:buyerId",
    {
      preHandler: view,
      schema: {
        params: customerParamsSchema,
        body: customerPatchSchema,
        response: { 200: envelopeSchema(customerDetailSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(
        await service.setNote(
          await shopCallerOf(request),
          request.params.buyerId,
          request.body.note
        ),
        {
          message: "Catatan disimpan",
        }
      );
    }
  );
};
