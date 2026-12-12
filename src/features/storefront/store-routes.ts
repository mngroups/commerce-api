import { storefrontViewSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { StorefrontService } from "./service.js";

/** `GET /store/v1/storefront`: the config the shop's storefront renders. */
export const storeStorefrontRoutes: FastifyPluginAsyncZod<{
  service: StorefrontService;
  shopOf: (request: FastifyRequest) => Promise<string>;
}> = async (app, { service, shopOf }) => {
  app.get(
    "/storefront",
    { schema: { response: { 200: envelopeSchema(storefrontViewSchema) } } },
    async (request, reply) => {
      const token = request.headers["x-preview-token"];
      const view = await service.storeView(
        await shopOf(request),
        typeof token === "string" ? token : undefined
      );
      if (view.preview) reply.header("cache-control", "no-store");
      reply.ok(view);
    }
  );
};
