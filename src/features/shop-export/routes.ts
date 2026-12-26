import { Readable } from "node:stream";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import type { ShopExportService } from "./service.js";

/** A seller downloads their own shop's data. No plan or shop-status check, on purpose. */
export const shopExportRoutes: FastifyPluginAsyncZod<{ service: ShopExportService }> = async (
  app,
  { service }
) => {
  const downloads = [
    ["products", "produk.csv", PERMISSIONS.productManage],
    ["orders", "pesanan.csv", PERMISSIONS.orderManage],
  ] as const;

  for (const [name, filename, permission] of downloads) {
    // Not enveloped: a CSV stream. The schema documents it; streams skip the serializer.
    app.get(
      `/v1/shop/export/${name}.csv`,
      {
        preHandler: app.requirePermission(permission),
        schema: { response: { 200: z.string() } },
      },
      async (request, reply) => {
        const caller = await shopCallerOf(request);
        // A stream from an async handler: `return reply` so Fastify waits for it to finish.
        return (
          reply
            .header("content-type", "text/csv; charset=utf-8")
            .header("content-disposition", `attachment; filename="${filename}"`)
            // The declared `z.string()` types `send`; a stream is sent as-is, unserialized.
            .send(Readable.from(service[name](caller)) as unknown as string)
        );
      }
    );
  }
};
