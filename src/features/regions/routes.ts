import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { searchRegions } from "./service.js";

export const regionSchema = z.object({
  code: z.string(),
  village: z.string(),
  district: z.string(),
  district_code: z.string(),
  city: z.string(),
  province: z.string(),
  postal_code: z.string(),
});

/** The data changes once a year at most. */
const CACHE = "public, max-age=86400";

/**
 * `GET /regions?q=`: villages for an address picker. Registered in the Store API (public, for
 * buyers) and under `/v1` (signed-in staff).
 */
export const regionRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/regions",
    {
      schema: {
        querystring: z.object({ q: z.string().max(100).default("") }),
        response: { 200: envelopeSchema(z.object({ items: z.array(regionSchema) })) },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", CACHE);
      reply.ok({ items: searchRegions(request.query.q) });
    }
  );
};
