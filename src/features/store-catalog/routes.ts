import { storeCategorySchema, storeProductListSchema, storeProductSchema } from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notModified } from "../../store/http-cache.js";
import type { StoreCatalogService } from "./service.js";

/** `?shop=<slug>` picks a shop explicitly (the mall); otherwise `x-shop-host` decides. */
const shopQuery = { shop: z.string().min(1).max(60).optional() };

export const storeCatalogRoutes: FastifyPluginAsyncZod<{
  service: StoreCatalogService;
  shopOf: (request: FastifyRequest, slug?: string) => Promise<string>;
}> = async (app, { service, shopOf }) => {
  app.get(
    "/products",
    {
      schema: {
        querystring: z.object({
          ...shopQuery,
          page: z.coerce.number().int().min(1).default(1),
          page_size: z.coerce.number().int().min(1).max(60).default(24),
          search: z.string().trim().min(1).max(100).optional(),
          category: z.string().min(1).max(60).optional(),
          /** Picked products (homepage sections): 1–24 comma-separated ids; other filters are ignored. */
          ids: z
            .string()
            .transform((v) => v.split(","))
            .pipe(z.array(z.uuid()).min(1).max(24))
            .optional(),
        }),
        response: { 200: envelopeSchema(storeProductListSchema) },
      },
    },
    async (request, reply) => {
      const data = await service.list(await shopOf(request, request.query.shop), request.query);
      if (!notModified(request, reply, data)) reply.ok(data);
    }
  );

  app.get(
    "/products/:slug",
    {
      schema: {
        params: z.object({ slug: z.string().min(1).max(60) }),
        querystring: z.object(shopQuery),
        response: { 200: envelopeSchema(storeProductSchema) },
      },
    },
    async (request, reply) => {
      const data = await service.get(
        await shopOf(request, request.query.shop),
        request.params.slug
      );
      if (!notModified(request, reply, data)) reply.ok(data);
    }
  );

  app.get(
    "/categories",
    {
      schema: {
        querystring: z.object(shopQuery),
        response: { 200: envelopeSchema(z.array(storeCategorySchema)) },
      },
    },
    async (request, reply) => {
      const data = await service.categories(await shopOf(request, request.query.shop));
      if (!notModified(request, reply, data)) reply.ok(data);
    }
  );
};
