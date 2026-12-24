import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  categoryInputSchema,
  categoryListSchema,
  categorySchema,
  idParamSchema,
  mediaAddSchema,
  mediaOrderSchema,
  mediaParamSchema,
  productCreateSchema,
  productDetailSchema,
  productListSchema,
  productPatchSchema,
  productQuerySchema,
  variantsPutSchema,
} from "./schema.js";
import type { CatalogService } from "./service.js";

const empty = envelopeSchema(z.null());

export const catalogRoutes: FastifyPluginAsyncZod<{ service: CatalogService }> = async (
  app,
  { service }
) => {
  const read = app.requirePermission(PERMISSIONS.productManage, PERMISSIONS.orderView);
  const write = app.requirePermission(PERMISSIONS.productManage);
  const detail = envelopeSchema(productDetailSchema);

  app.get(
    "/v1/catalog/products",
    {
      preHandler: read,
      schema: {
        querystring: productQuerySchema,
        response: { 200: envelopeSchema(productListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.listProducts(await shopCallerOf(request), request.query));
    }
  );

  app.post(
    "/v1/catalog/products",
    { preHandler: write, schema: { body: productCreateSchema, response: { 201: detail } } },
    async (request, reply) => {
      reply.ok(await service.createProduct(await shopCallerOf(request), request.body), {
        code: 201,
        message: "Produk berhasil dibuat",
      });
    }
  );

  app.get(
    "/v1/catalog/products/:id",
    { preHandler: read, schema: { params: idParamSchema, response: { 200: detail } } },
    async (request, reply) => {
      reply.ok(await service.getProduct(await shopCallerOf(request), request.params.id));
    }
  );

  app.patch(
    "/v1/catalog/products/:id",
    {
      preHandler: write,
      schema: { params: idParamSchema, body: productPatchSchema, response: { 200: detail } },
    },
    async (request, reply) => {
      reply.ok(
        await service.updateProduct(await shopCallerOf(request), request.params.id, request.body),
        {
          message: "Produk diperbarui",
        }
      );
    }
  );

  app.delete(
    "/v1/catalog/products/:id",
    { preHandler: write, schema: { params: idParamSchema, response: { 200: empty } } },
    async (request, reply) => {
      await service.archiveProduct(await shopCallerOf(request), request.params.id);
      reply.ok(null, { message: "Produk diarsipkan" });
    }
  );

  app.put(
    "/v1/catalog/products/:id/variants",
    {
      preHandler: write,
      schema: { params: idParamSchema, body: variantsPutSchema, response: { 200: detail } },
    },
    async (request, reply) => {
      reply.ok(
        await service.upsertVariants(
          await shopCallerOf(request),
          request.params.id,
          request.body.variants
        ),
        {
          message: "Varian diperbarui",
        }
      );
    }
  );

  app.post(
    "/v1/catalog/products/:id/media",
    {
      preHandler: write,
      schema: { params: idParamSchema, body: mediaAddSchema, response: { 201: detail } },
    },
    async (request, reply) => {
      reply.ok(
        await service.addMedia(await shopCallerOf(request), request.params.id, request.body),
        { code: 201 }
      );
    }
  );

  app.put(
    "/v1/catalog/products/:id/media/order",
    {
      preHandler: write,
      schema: { params: idParamSchema, body: mediaOrderSchema, response: { 200: detail } },
    },
    async (request, reply) => {
      reply.ok(
        await service.reorderMedia(await shopCallerOf(request), request.params.id, request.body.ids)
      );
    }
  );

  app.delete(
    "/v1/catalog/products/:id/media/:mediaId",
    { preHandler: write, schema: { params: mediaParamSchema, response: { 200: detail } } },
    async (request, reply) => {
      reply.ok(
        await service.removeMedia(
          await shopCallerOf(request),
          request.params.id,
          request.params.mediaId
        )
      );
    }
  );

  app.get(
    "/v1/catalog/categories",
    { preHandler: read, schema: { response: { 200: envelopeSchema(categoryListSchema) } } },
    async (request, reply) => {
      reply.ok(await service.listCategories(await shopCallerOf(request)));
    }
  );

  app.post(
    "/v1/catalog/categories",
    {
      preHandler: write,
      schema: { body: categoryInputSchema, response: { 201: envelopeSchema(categorySchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.createCategory(await shopCallerOf(request), request.body), {
        code: 201,
      });
    }
  );

  app.patch(
    "/v1/catalog/categories/:id",
    {
      preHandler: write,
      schema: {
        params: idParamSchema,
        body: categoryInputSchema,
        response: { 200: envelopeSchema(categorySchema) },
      },
    },
    async (request, reply) => {
      reply.ok(
        await service.updateCategory(await shopCallerOf(request), request.params.id, request.body)
      );
    }
  );

  app.delete(
    "/v1/catalog/categories/:id",
    { preHandler: write, schema: { params: idParamSchema, response: { 200: empty } } },
    async (request, reply) => {
      await service.deleteCategory(await shopCallerOf(request), request.params.id);
      reply.ok(null, { message: "Kategori dihapus" });
    }
  );
};
