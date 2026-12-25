import { type AuthUser, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { PERMISSIONS } from "../../permissions.js";
import { shopIdParamsSchema } from "../plans/schema.js";
import {
  addedOwnerSchema,
  addOwnerBodySchema,
  ownerParamsSchema,
  removedOwnerSchema,
  shopOwnerListSchema,
} from "./schema.js";
import type { ShopsService } from "./service.js";

export const shopOwnerRoutes: FastifyPluginAsyncZod<{ service: ShopsService }> = async (
  app,
  { service }
) => {
  app.get(
    "/v1/platform/shops/:id/owners",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        params: shopIdParamsSchema,
        response: { 200: envelopeSchema(shopOwnerListSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await service.listOwners(request.params.id));
    }
  );

  app.post(
    "/v1/platform/shops/:id/owners",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        params: shopIdParamsSchema,
        body: addOwnerBodySchema,
        response: { 200: envelopeSchema(addedOwnerSchema), 201: envelopeSchema(addedOwnerSchema) },
      },
    },
    async (request, reply) => {
      const user = request.user as AuthUser;
      const added = await service.addOwner(request.params.id, { id: user.id }, request.body);
      reply.ok(added, {
        code: added.temporary_password ? 201 : 200,
        message: "Pemilik ditambahkan",
      });
    }
  );

  app.delete(
    "/v1/platform/shops/:id/owners/:userId",
    {
      preHandler: app.requirePermission(PERMISSIONS.platformShopManage),
      schema: {
        params: ownerParamsSchema,
        response: { 200: envelopeSchema(removedOwnerSchema) },
      },
    },
    async (request, reply) => {
      const user = request.user as AuthUser;
      const { id, userId } = request.params;
      reply.ok(await service.removeOwner(id, { id: user.id }, userId), {
        message: "Akses pemilik dicabut",
      });
    }
  );
};
