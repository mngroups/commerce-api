import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { paymentEvents } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import type { GatewayRegistry } from "../../ports/payment.js";
import { ordersRepository } from "../orders/repository.js";
import { MESSAGES_PAYMENTS, type PaymentService } from "./ensure.js";

export { MESSAGES_PAYMENTS };

const DUPLICATE = Symbol("duplicate");

/**
 * Gateway callbacks (Store API scope, public, not rate-limited). First write wins:
 * `(provider, external_ref, event)` is unique, so a redelivery answers `duplicate: true`
 * and changes nothing. Event and its effect commit together, so a failure is retried.
 */
export const paymentRoutes: FastifyPluginAsyncZod<{
  db: Db;
  gateways: GatewayRegistry;
  payments: PaymentService;
}> = async (app, { db, gateways, payments }) => {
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
      const provider = Object.hasOwn(gateways, name)
        ? gateways[name as keyof GatewayRegistry]
        : undefined;
      const event = provider?.parseWebhook?.(request.body);
      if (!event) throw new AppError(404, MESSAGES_PAYMENTS.unknownProvider);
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
        const order = z.uuid().safeParse(event.payableId).success
          ? await ordersRepository.lock(tx, event.payableId)
          : null;
        if (!order) throw new AppError(404, MESSAGES_PAYMENTS.orderNotFound);
        await payments.confirmFromGateway(tx, order, event, name);
        return null;
      });
      reply.ok({ duplicate: result === DUPLICATE });
    }
  );
};
