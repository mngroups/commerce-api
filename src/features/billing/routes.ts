import { type AuthUser, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { actorNameOf, shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import { shopIdParamsSchema } from "../plans/schema.js";
import {
  adjustmentBodySchema,
  attentionSchema,
  buildResultSchema,
  invoiceIdParamsSchema,
  invoiceLineParamsSchema,
  invoiceListSchema,
  invoiceViewSchema,
  platformInvoiceQuerySchema,
  runDraftsBodySchema,
  sellerInvoiceQuerySchema,
  setupInvoiceBodySchema,
  setupInvoiceResultSchema,
} from "./schema.js";
import type { BillingService } from "./service.js";

export const billingRoutes: FastifyPluginAsyncZod<{ service: BillingService }> = async (
  app,
  { service }
) => {
  const seller = { preHandler: app.requirePermission(PERMISSIONS.billingView) };
  const operator = { preHandler: app.requirePermission(PERMISSIONS.platformBillingManage) };

  app.get(
    "/v1/shop/billing/invoices",
    {
      ...seller,
      schema: {
        querystring: sellerInvoiceQuerySchema,
        response: { 200: envelopeSchema(invoiceListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.sellerList(await shopCallerOf(request), request.query));
    }
  );

  app.get(
    "/v1/shop/billing/invoices/:id",
    {
      ...seller,
      schema: {
        params: invoiceIdParamsSchema,
        response: { 200: envelopeSchema(invoiceViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.sellerGet(await shopCallerOf(request), request.params.id));
    }
  );

  app.post(
    "/v1/shop/billing/invoices/:id/pay",
    {
      ...seller,
      schema: {
        params: invoiceIdParamsSchema,
        response: { 200: envelopeSchema(invoiceViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.sellerPay(await shopCallerOf(request), request.params.id));
    }
  );

  app.get(
    "/v1/platform/billing/invoices",
    {
      ...operator,
      schema: {
        querystring: platformInvoiceQuerySchema,
        response: { 200: envelopeSchema(invoiceListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.platformList(request.query));
    }
  );

  app.get(
    "/v1/platform/billing/invoices/:id",
    {
      ...operator,
      schema: {
        params: invoiceIdParamsSchema,
        response: { 200: envelopeSchema(invoiceViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.platformGet(request.params.id));
    }
  );

  app.post(
    "/v1/platform/billing/invoices/:id/lines",
    {
      ...operator,
      schema: {
        params: invoiceIdParamsSchema,
        body: adjustmentBodySchema,
        response: { 201: envelopeSchema(invoiceViewSchema) },
      },
    },
    async (request, reply) => {
      const view = await service.addAdjustment(
        request.params.id,
        request.body,
        actorNameOf(request.user as AuthUser)
      );
      reply.ok(view, { code: 201, message: "Penyesuaian ditambahkan" });
    }
  );

  app.delete(
    "/v1/platform/billing/invoices/:id/lines/:lineId",
    {
      ...operator,
      schema: {
        params: invoiceLineParamsSchema,
        response: { 200: envelopeSchema(invoiceViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.removeAdjustment(request.params.id, request.params.lineId), {
        message: "Penyesuaian dihapus",
      });
    }
  );

  app.post(
    "/v1/platform/billing/invoices/:id/issue",
    {
      ...operator,
      schema: {
        params: invoiceIdParamsSchema,
        response: { 200: envelopeSchema(invoiceViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.issue(request.params.id), { message: "Tagihan diterbitkan" });
    }
  );

  app.post(
    "/v1/platform/billing/invoices/:id/void",
    {
      ...operator,
      schema: {
        params: invoiceIdParamsSchema,
        response: { 200: envelopeSchema(invoiceViewSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.void(request.params.id), { message: "Tagihan dibatalkan" });
    }
  );

  app.post(
    "/v1/platform/shops/:id/setup-invoice",
    {
      ...operator,
      schema: {
        params: shopIdParamsSchema,
        body: setupInvoiceBodySchema,
        response: {
          // Nothing to bill: a free setup without extras.
          200: envelopeSchema(setupInvoiceResultSchema),
          201: envelopeSchema(setupInvoiceResultSchema),
        },
      },
    },
    async (request, reply) => {
      const result = await service.billSetup(
        request.params.id,
        request.body,
        actorNameOf(request.user as AuthUser)
      );
      if (result.items.length > 0) {
        reply.ok(result, { code: 201, message: "Draf tagihan setup dibuat" });
      } else {
        reply.ok(result, { message: "Setup toko ini gratis, tidak ada tagihan" });
      }
    }
  );

  app.get(
    "/v1/platform/billing/attention",
    { ...operator, schema: { response: { 200: envelopeSchema(attentionSchema) } } },
    async (_request, reply) => {
      reply.ok(await service.attention());
    }
  );

  app.post(
    "/v1/platform/billing/drafts",
    {
      ...operator,
      schema: { body: runDraftsBodySchema, response: { 200: envelopeSchema(buildResultSchema) } },
    },
    async (request, reply) => {
      const now = request.body.now ? new Date(request.body.now) : new Date();
      reply.ok(await service.runDrafts(now));
    }
  );
};
