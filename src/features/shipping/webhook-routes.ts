import { timingSafeEqual } from "node:crypto";
import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import type { SecretBox } from "../../lib/secret-box.js";
import { shippingAccountById, updateShippingAccount } from "./accounts.js";
import type { BookingService } from "./booking.js";
import { MESSAGES_SHIPPING } from "./messages.js";
import { WEBHOOK_HEADER } from "./seller-service.js";

function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Biteship's callbacks, one URL per shop account (Store API scope: public, not rate-limited).
 * The secret header is checked before anything is written or asked. The body only names an
 * order: what happened to it is read from Biteship, so a leaked secret can move nothing. Calls
 * about orders that are not ours answer 200; only an unreachable Biteship answers 502, which
 * makes it call again.
 */
export const shippingWebhookRoutes: FastifyPluginAsyncZod<{
  db: Db;
  booking: BookingService;
  box: SecretBox | null;
}> = async (app, { db, booking, box }) => {
  // Biteship checks a new webhook with an empty JSON body, which the default parser refuses.
  // This plugin is encapsulated: other routes keep theirs.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    try {
      done(null, JSON.parse(String(body)));
    } catch {
      done(null, null);
    }
  });

  app.post(
    "/shipping/webhook/:provider/:accountId",
    {
      config: { rateLimit: false },
      schema: {
        hide: true,
        params: z.object({ provider: z.string().min(1).max(40), accountId: z.string().max(64) }),
        response: { 200: envelopeSchema(z.object({ ignored: z.boolean() })) },
      },
    },
    async (request, reply) => {
      const { provider, accountId } = request.params;
      // system: a webhook names no shop until its account is found by id.
      const account = await withSystem(db, async (tx) =>
        z.uuid().safeParse(accountId).success ? shippingAccountById(tx, accountId) : null
      );
      const known =
        account && box && account.provider === provider
          ? sameSecret(request.headers[WEBHOOK_HEADER], box.open(account.webhookSecretEnc))
          : false;
      if (!account || !known) throw new AppError(401, MESSAGES_SHIPPING.badWebhook);

      // system: the account names its shop, and only its own row is touched.
      await withSystem(db, (tx) =>
        updateShippingAccount(tx, account.id, { lastWebhookAt: new Date() })
      );
      const named = z.object({ order_id: z.string().min(1).max(80) }).safeParse(request.body);
      // `""`: the key is gone, so no parcel of this account is on its way.
      if (!named.success || !account.credentialsEnc) return reply.ok({ ignored: true });
      try {
        await booking.applyExternal(account, named.data.order_id);
      } catch (err) {
        if (err instanceof AppError && err.code === 404) return reply.ok({ ignored: true });
        throw err;
      }
      return reply.ok({ ignored: false });
    }
  );
};
