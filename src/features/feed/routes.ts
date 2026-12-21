import { storeFeedSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { ShopRow } from "../../db/schema/index.js";
import type { FeedService } from "./service.js";

/** `GET /store/v1/feed`: the storefront renders it as Google/Meta XML and caches it. */
export const storeFeedRoutes: FastifyPluginAsyncZod<{
  service: FeedService;
  shopRow: (request: FastifyRequest) => Promise<ShopRow>;
}> = async (app, { service, shopRow }) => {
  app.get(
    "/feed",
    { schema: { response: { 200: envelopeSchema(storeFeedSchema) } } },
    async (request, reply) => {
      const host = request.headers["x-shop-host"];
      reply.ok(
        await service.feed(await shopRow(request), typeof host === "string" ? host : undefined)
      );
    }
  );
};
