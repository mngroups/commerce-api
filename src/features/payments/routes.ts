import { AppError, envelopeSchema } from "@mono/server-kit";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { paymentEvents, type ShopPaymentAccountRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { GatewayCredentials, GatewayRegistry } from "../../ports/payment.js";
import { ordersRepository } from "../orders/repository.js";
import { accountById, credentialsOf, touchWebhook } from "./accounts.js";
import { MESSAGES_PAYMENTS, type PaymentService } from "./ensure.js";
import { keyModeOf, notificationShape, refusalReason } from "./webhook-refusal.js";

export { MESSAGES_PAYMENTS };

const DUPLICATE = Symbol("duplicate");

/** Purged (`""`) or unopenable keys (e.g. a changed key) verify nothing. */
function openedOrNull(box: SecretBox, account: ShopPaymentAccountRow): GatewayCredentials | null {
  try {
    return account.credentialsEnc ? credentialsOf(box, account) : null;
  } catch {
    return null;
  }
}
const IGNORED = Symbol("ignored");

const REFUSED = Symbol("refused");

/**
 * Gateway callbacks (Store API scope, public, not rate-limited), one URL per shop account:
 * `/payments/webhook/:provider/:accountId`. Order of work (spec §4):
 * 1. the account's own token verifies the call before anything is written, so a forged
 *    delivery can never take the idempotency slot of the real one;
 * 2. an event that is not a payment of this account's orders is acknowledged and ignored
 *    (a gateway dashboard's "test callback" included);
 * 3. first write wins on `(provider, external_ref, event)`: a redelivery is `duplicate`;
 * 4. a paid event confirms the order. An expected refusal (wrong amount, order cancelled or
 *    too late, stock gone) keeps the event on record for a manual refund (spec §7) and answers
 *    `refused`; an unexpected failure rolls back both, so the gateway retries.
 */
export const paymentRoutes: FastifyPluginAsyncZod<{
  db: Db;
  gateways: GatewayRegistry;
  payments: PaymentService;
  box: SecretBox | null;
}> = async (app, { db, gateways, payments, box }) => {
  app.post(
    "/payments/webhook/:provider/:accountId",
    {
      config: { rateLimit: false },
      schema: {
        hide: true,
        params: z.object({ provider: z.string().min(1).max(40), accountId: z.string().max(64) }),
        response: {
          200: envelopeSchema(
            z.object({ duplicate: z.boolean(), ignored: z.boolean(), refused: z.boolean() })
          ),
        },
      },
    },
    async (request, reply) => {
      const { provider: name, accountId } = request.params;
      const gateway = Object.hasOwn(gateways, name)
        ? gateways[name as keyof GatewayRegistry]
        : undefined;
      // system: a webhook names no shop until its account is found by id.
      const account = await withSystem(db, async (tx) =>
        z.uuid().safeParse(accountId).success ? accountById(tx, accountId) : null
      );
      const credentials =
        account && box && account.provider === name ? openedOrNull(box, account) : null;
      const verified =
        credentials &&
        gateway?.verifyWebhook?.(request.headers, credentials, request.body) === true;
      if (!verified || !account || !gateway) {
        request.log.warn(
          {
            provider: name,
            accountId,
            reason: refusalReason({ gateway, account, name, box, credentials }),
            // Safe fields only: never the signature, a token or a key.
            keyMode: credentials ? keyModeOf(name, credentials) : undefined,
            body: notificationShape(request.body),
          },
          "payment webhook refused"
        );
        throw new AppError(401, MESSAGES_PAYMENTS.badWebhook);
      }

      // system: the account names its shop; every query below checks it.
      await withSystem(db, (tx) => touchWebhook(tx, account.id, new Date()));
      const event = gateway.parseWebhook?.(request.body) ?? null;
      // system: the account names its shop; the order must belong to it and to this account.
      const result = await withSystem(db, async (tx) => {
        if (!event || !z.uuid().safeParse(event.payableId).success) return IGNORED;
        const order = await ordersRepository.lock(tx, event.payableId);
        if (!order || order.shopId !== account.shopId || order.paymentAccountId !== account.id)
          return IGNORED;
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
        try {
          await tx.transaction((sp) => payments.confirmFromGateway(sp, order, event, name));
        } catch (err) {
          if (!(err instanceof AppError)) throw err;
          request.log.warn(
            { orderId: order.id, externalRef: event.externalRef, reason: err.message },
            "gateway payment refused; kept for manual refund"
          );
          return REFUSED;
        }
        return null;
      });
      reply.ok({
        duplicate: result === DUPLICATE,
        ignored: result === IGNORED,
        refused: result === REFUSED,
      });
    }
  );
};
