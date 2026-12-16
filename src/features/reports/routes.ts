import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { secretMatches } from "../../lib/bearer-secret.js";
import { platformReportSchema } from "./schema.js";
import type { ReportsService } from "./service.js";

/** Read-only facts for Monexa Insight: bearer `REPORTS_SECRET`, hidden from the spec. */
export const reportRoutes: FastifyPluginAsyncZod<{
  secret: string;
  service: ReportsService;
}> = async (app, { secret, service }) => {
  app.get(
    "/internal/reports/platform",
    {
      onRequest: async (request: { headers: { authorization?: string } }) => {
        if (!secretMatches(request.headers.authorization, secret)) {
          throw new AppError(401, "Tidak diizinkan");
        }
      },
      // `public` skips the JWT hook; the secret guard replaces it.
      config: { public: true, rateLimit: false as const },
      schema: { hide: true, response: { 200: envelopeSchema(platformReportSchema) } },
    },
    async (_request, reply) => {
      reply.ok(await service.platform());
    }
  );
};
