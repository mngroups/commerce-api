import {
  MALL_SORTS,
  mallProductListSchema,
  mallProductSchema,
  mallShopSchema,
  platformCategorySchema,
} from "@mono/commerce";
import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notModified } from "../../store/http-cache.js";
import type { PlatformCategoriesService } from "../platform-categories/service.js";
import type { MallCatalogService } from "./service.js";

const slug = z.string().min(1).max(60);

/** The mall's catalog, mounted at `/store/v1/mall`, behind the mall client credential. */
export const mallCatalogRoutes: FastifyPluginAsyncZod<{
  service: MallCatalogService;
  categories: PlatformCategoriesService;
  guard: (request: FastifyRequest) => Promise<void>;
}> = async (app, { service, categories, guard }) => {
  app.addHook("onRequest", guard);

  app.get(
    "/categories",
    { schema: { response: { 200: envelopeSchema(z.array(platformCategorySchema)) } } },
    async (request, reply) => {
      const data = await categories.list();
      if (!notModified(request, reply, data)) reply.ok(data);
    }
  );

  app.get(
    "/products",
    {
      schema: {
        querystring: z.object({
          page: z.coerce.number().int().min(1).default(1),
          page_size: z.coerce.number().int().min(1).max(60).default(24),
          search: z.string().trim().max(100).optional(),
          category: slug.optional(),
          shop: slug.optional(),
          sort: z.enum(MALL_SORTS).optional(),
        }),
        response: { 200: envelopeSchema(mallProductListSchema) },
      },
    },
    async (request, reply) => {
      const data = await service.list(request.query);
      if (!notModified(request, reply, data)) reply.ok(data);
    }
  );

  app.get(
    "/products/:shop/:slug",
    {
      schema: {
        params: z.object({ shop: slug, slug }),
        response: { 200: envelopeSchema(mallProductSchema) },
      },
    },
    async (request, reply) => {
      const data = await service.get(request.params.shop, request.params.slug);
      if (!notModified(request, reply, data)) reply.ok(data);
    }
  );

  app.get(
    "/shops/:slug",
    {
      schema: {
        params: z.object({ slug }),
        response: { 200: envelopeSchema(mallShopSchema) },
      },
    },
    async (request, reply) => {
      const data = await service.shop(request.params.slug);
      if (!notModified(request, reply, data)) reply.ok(data);
    }
  );
};
