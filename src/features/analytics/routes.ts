import { storeEventSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import type { ShopRow } from "../../db/schema/index.js";
import { PERMISSIONS } from "../../permissions.js";
import { type AnalyticsRange, analyticsQuerySchema, analyticsSchema } from "./schema.js";
import type { AnalyticsService } from "./service.js";

const rangeOf = (q: { range: "7" | "30" | "90" }) => Number(q.range) as AnalyticsRange;

/** Seller analytics: `GET /v1/analytics` and its CSV. */
export const analyticsRoutes: FastifyPluginAsyncZod<{ service: AnalyticsService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/analytics",
    {
      preHandler: app.requirePermission(PERMISSIONS.orderView),
      schema: {
        querystring: analyticsQuerySchema,
        response: { 200: envelopeSchema(analyticsSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.summary(shopCallerOf(request.user), rangeOf(request.query)));
    }
  );

  // Not enveloped: a small CSV, one row per day.
  app.get(
    "/v1/analytics/export.csv",
    {
      preHandler: app.requirePermission(PERMISSIONS.orderView),
      schema: { querystring: analyticsQuerySchema, response: { 200: z.string() } },
    },
    async (request, reply) => {
      const range = rangeOf(request.query);
      const csv = await service.exportCsv(shopCallerOf(request.user), range);
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="analisis-${range}d.csv"`)
        .send(csv);
    }
  );
};

/** Per shop and visitor: the storefront server forwards every buyer from one address. */
export const EVENTS_PER_MINUTE = 120;

/** `POST /store/v1/events`: one anonymous storefront event, always 204 once valid. */
export const storeEventRoutes: FastifyPluginAsyncZod<{
  service: AnalyticsService;
  shopRow: (request: FastifyRequest) => Promise<ShopRow>;
}> = async (app, { service, shopRow }) => {
  app.post(
    "/events",
    {
      config: {
        rateLimit: {
          max: EVENTS_PER_MINUTE,
          timeWindow: "1 minute",
          keyGenerator: (request: FastifyRequest) =>
            `event:${request.headers["x-shop-host"] ?? ""}:${(request.body as { visitor_id?: string } | undefined)?.visitor_id ?? request.ip}`,
        },
      },
      schema: { body: storeEventSchema, response: { 204: z.null() } },
    },
    async (request, reply) => {
      const shop = await shopRow(request);
      const host = request.headers["x-shop-host"];
      await service.track(shop, request.body, typeof host === "string" ? host : undefined);
      return reply.code(204).send(null);
    }
  );
};
