import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { paymentEvents } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import type { PaymentProvider } from "../../ports/payment.js";
import { confirmPaid } from "../orders/confirm.js";
import { ordersRepository } from "../orders/repository.js";

export const MESSAGES_PAYMENTS = {
  unknownProvider: "Tidak ditemukan",
  orderNotFound: "Pesanan tidak ditemukan",
  amount: "Jumlah pembayaran tidak sesuai",
} as const;

const DUPLICATE = Symbol("duplicate");

/**
 * Gateway callbacks (Store API scope, public, not rate-limited). First write wins:
 * `(provider, external_ref, event)` is unique, so a redelivery answers `duplicate: true`
 * and changes nothing. Event and its effect commit together, so a failure is retried.
 */
export const paymentRoutes: FastifyPluginAsyncZod<{
  db: Db;
  providers: Record<string, PaymentProvider>;
}> = async (app, { db, providers }) => {
  app.post(
    "/payments/webhook/:provider",
    {
      config: { rateLimit: false },
      schema: {
        hide: true,
        params: z.object({ provider: z.string().min(1).max(40) }),
        response: { 200: envelopeSchema(z.object({ duplicate: z.boolean() })) },
      },
    },
    async (request, reply) => {
      const name = request.params.provider;
      const provider = Object.hasOwn(providers, name) ? providers[name] : undefined;
      if (!provider) throw new AppError(404, MESSAGES_PAYMENTS.unknownProvider);
      const event = await provider.parseWebhook({ headers: request.headers, body: request.body });
      // system: a webhook names no shop until its order is found by id.
      const result = await withSystem(db, async (tx) => {
        try {
          await tx.transaction(async (sp) => {
            await sp.insert(paymentEvents).values({
              provider: name,
              externalRef: event.externalRef,
              event: event.status,
              payload: request.body ?? {},
            });
          });
        } catch (err) {
          if (isUniqueViolation(err)) return DUPLICATE;
          throw err;
        }
        if (event.status !== "paid") return null;
        const order = z.uuid().safeParse(event.externalRef).success
          ? await ordersRepository.lock(tx, event.externalRef)
          : null;
        if (!order) throw new AppError(404, MESSAGES_PAYMENTS.orderNotFound);
        if (event.amount !== order.total) throw new AppError(422, MESSAGES_PAYMENTS.amount);
        await confirmPaid(tx, order.id, {
          source: "system",
          actor: name,
          now: new Date(),
          gatewayFee: event.fee,
          externalRef: event.externalRef,
        });
        return null;
      });
      reply.ok({ duplicate: result === DUPLICATE });
    }
  );
};
