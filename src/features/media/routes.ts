import { AppError } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Presigner } from "../../app.js";

/** How long a signed read stays valid. */
const SIGNED_FOR_SECONDS = 3600;
/** Browsers and CDNs may reuse the redirect, but only while the signature still holds. */
const CACHE_SECONDS = 3000;
// The upload key shape: `uploads/<uuid>/<name>`, with the name as the presigner sanitizes it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Public reads of product media from a **private** bucket: `GET /media/uploads/:uuid/:name`
 * redirects to a short-lived signed URL. Point `MEDIA_BASE_URL` at `<this API>/media` when
 * the bucket can't be public (Backblaze B2 needs a payment history for that). Product media
 * is public anyway, and the uuid in every key makes keys unguessable; only the upload key
 * shape is signed, so nothing else in the bucket is reachable.
 */
export const mediaRoutes: FastifyPluginAsyncZod<{ presigner: Presigner }> = async (
  app,
  { presigner }
) => {
  app.get(
    "/media/uploads/:uuid/:name",
    {
      // `public` skips the staff JWT hook; a storefront page loads many images at once.
      config: { public: true, rateLimit: false as const },
      schema: {
        hide: true,
        params: z.object({ uuid: z.string(), name: z.string() }),
        response: { 302: z.null() },
      },
    },
    async (request, reply) => {
      const { uuid, name } = request.params;
      if (!UUID.test(uuid) || !NAME.test(name)) throw new AppError(404, "Berkas tidak ditemukan");
      const { url } = await presigner.presignDownload({
        key: `uploads/${uuid}/${name}`,
        filename: name,
        expiresInSeconds: SIGNED_FOR_SECONDS,
      });
      reply
        .header("cache-control", `public, max-age=${CACHE_SECONDS}`)
        // Helmet's same-origin CORP would stop the admin and storefronts (other origins)
        // from showing the image in an <img>.
        .header("cross-origin-resource-policy", "cross-origin")
        .redirect(url, 302);
    }
  );
};
