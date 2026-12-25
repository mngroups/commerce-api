import { envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { orgOf } from "../../auth-context.js";
import { myShops } from "./resolve.js";

const myShopsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      logo_url: z.string().nullable(),
    })
  ),
  org_wide: z.boolean(),
});

export const shopAccessRoutes: FastifyPluginAsyncZod<{ mediaBaseUrl?: string }> = async (
  app,
  { mediaBaseUrl }
) => {
  // Signed-in member of an org; no permission and no shop header (this picks the shop).
  app.get(
    "/v1/shop/mine",
    { schema: { response: { 200: envelopeSchema(myShopsSchema) } } },
    async (request, reply) => {
      const user = orgOf(request.user);
      const { db, singleShopId } = app.shopAccess;
      reply.ok(
        await myShops(db, { orgId: user.orgId, userId: user.id, singleShopId, mediaBaseUrl })
      );
    }
  );
};
