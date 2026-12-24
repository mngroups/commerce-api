import { storeCrawlSchema, storeEventSchema } from "@mono/commerce";
import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import type { ShopRow } from "../../db/schema/index.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  type AnalyticsRange,
  adsReportSchema,
  analyticsQuerySchema,
  analyticsSchema,
} from "./schema.js";
import { type AnalyticsService, CRAWLS_PER_MINUTE } from "./service.js";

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
      reply.ok(await service.summary(await shopCallerOf(request), rangeOf(request.query)));
    }
  );

  app.get(
    "/v1/analytics/ads",
    {
      preHandler: app.requirePermission(PERMISSIONS.orderView),
      schema: {
        querystring: analyticsQuerySchema,
        response: { 200: envelopeSchema(adsReportSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.ads(await shopCallerOf(request), rangeOf(request.query)));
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
      const csv = await service.exportCsv(await shopCallerOf(request), range);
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

/**
 * `POST /store/v1/crawls`: one AI crawler hit, always 204. Unknown, demo and sandbox shops and
 * shops over their per-minute budget (see `CRAWLS_PER_MINUTE`) are dropped silently: a bot
 * storm must never turn into errors for the storefront.
 */
export const storeCrawlRoutes: FastifyPluginAsyncZod<{
  service: AnalyticsService;
  shopRow: (request: FastifyRequest) => Promise<ShopRow>;
}> = async (app, { service, shopRow }) => {
  app.post(
    "/crawls",
    {
      config: {
        // Keyed per shop host, not by the forwarding server's address; the service drops hits
        // past CRAWLS_PER_MINUTE with a 204, so this only caps what an unknown host can cost.
        rateLimit: {
          max: CRAWLS_PER_MINUTE * 2,
          timeWindow: "1 minute",
          keyGenerator: (request: FastifyRequest) =>
            `crawl:${request.headers["x-shop-host"] ?? request.ip}`,
        },
      },
      schema: { body: storeCrawlSchema, response: { 204: z.null() } },
    },
    async (request, reply) => {
      const shop = await shopRow(request).catch((err) => {
        if (err instanceof AppError && err.code === 404) return null;
        throw err;
      });
      if (shop) await service.trackCrawl(shop, request.body);
      return reply.code(204).send(null);
    }
  );
};
