import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Jobs } from "../../jobs/runner.js";
import { secretMatches } from "../../lib/bearer-secret.js";

declare module "fastify" {
  interface FastifyInstance {
    /** The background jobs, for the Vercel entry (`api/index.ts`). */
    jobs: Jobs;
  }
}

/**
 * Scheduled endpoints for Vercel (GET, bearer `CRON_SECRET`), hidden from the spec and rate limits.
 * On Docker the worker runs the same jobs in a loop.
 */
export const cronRoutes: FastifyPluginAsyncZod<{ secret: string; jobs: Jobs }> = async (
  app,
  { secret, jobs }
) => {
  const guard = async (request: { headers: { authorization?: string } }) => {
    if (!secretMatches(request.headers.authorization, secret)) {
      throw new AppError(401, "Tidak diizinkan");
    }
  };
  const opts = {
    onRequest: guard,
    // `public` skips the JWT hook; the secret guard replaces it.
    config: { public: true, rateLimit: false as const },
  };
  const result = envelopeSchema(z.object({ processed: z.number() }));

  // Every 15 minutes (vercel.json): sweep, outbox and couriers in one run.
  app.get(
    "/internal/cron/tick",
    { ...opts, schema: { hide: true, response: { 200: result } } },
    async (_request, reply) => {
      reply.ok({ processed: await jobs.tick() });
    }
  );
  app.get(
    "/internal/cron/sweep",
    { ...opts, schema: { hide: true, response: { 200: result } } },
    async (_request, reply) => {
      reply.ok({ processed: await jobs.sweep() });
    }
  );
  app.get(
    "/internal/cron/outbox",
    { ...opts, schema: { hide: true, response: { 200: result } } },
    async (_request, reply) => {
      reply.ok({ processed: await jobs.outbox() });
    }
  );
  app.get(
    "/internal/cron/billing",
    { ...opts, schema: { hide: true, response: { 200: result } } },
    async (_request, reply) => {
      reply.ok({ processed: await jobs.billing() });
    }
  );
  app.get(
    "/internal/cron/shipments",
    { ...opts, schema: { hide: true, response: { 200: result } } },
    async (_request, reply) => {
      reply.ok({ processed: await jobs.shipments() });
    }
  );
  // Keeps shop owners to their own shops: narrows any "Pemilik Toko" who is org-wide.
  app.get(
    "/internal/cron/shop-access",
    { ...opts, schema: { hide: true, response: { 200: result } } },
    async (_request, reply) => {
      reply.ok({ processed: await jobs.shopAccessTidy() });
    }
  );

  app.get(
    "/internal/cron/ads",
    { ...opts, schema: { hide: true, response: { 200: result } } },
    async (_request, reply) => {
      reply.ok({ processed: await jobs.adsSync() });
    }
  );
};
