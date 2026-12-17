import { envelopeSchema } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "../../db/client.js";
import { type BuyerAuth, buyerTokenOf, currentBuyer } from "../../store/buyer-auth.js";
import { linkIdentity } from "./link.js";
import {
  buyerProfileSchema,
  buyerSessionSchema,
  identityVerifyResultSchema,
  identityVerifySchema,
  otpRequestSchema,
  otpVerifySchema,
  profilePatchSchema,
} from "./schema.js";
import { type BuyersService, toProfile } from "./service.js";

/** Registered inside the Store API scope (`/store/v1`). */
export const buyerRoutes: FastifyPluginAsyncZod<{
  db: Db;
  service: BuyersService;
  auth: BuyerAuth;
  /** The shop whose storefront asks, or null: signing in needs none. */
  shopFor: (request: FastifyRequest) => Promise<{ id: string; name: string } | null>;
}> = async (app, { db, service, auth, shopFor }) => {
  app.post(
    "/auth/otp",
    { schema: { body: otpRequestSchema, response: { 200: envelopeSchema(z.null()) } } },
    async (request, reply) => {
      const sent = await service.requestOtp(request.body, await shopFor(request));
      reply.ok(null, {
        message:
          sent.channel === "whatsapp"
            ? "Kode masuk sudah dikirim ke WhatsApp Anda"
            : "Kode masuk sudah dikirim ke email Anda",
      });
    }
  );

  app.post(
    "/auth/verify",
    { schema: { body: otpVerifySchema, response: { 200: envelopeSchema(buyerSessionSchema) } } },
    async (request, reply) => {
      reply.ok(await service.verifyOtp(request.body));
    }
  );

  app.post(
    "/auth/logout",
    { schema: { response: { 200: envelopeSchema(z.null()) } } },
    async (request, reply) => {
      const token = buyerTokenOf(request);
      if (token) await service.logout(token);
      reply.ok(null, { message: "Anda sudah keluar" });
    }
  );

  app.get(
    "/me",
    {
      preHandler: auth.requireBuyer,
      schema: { response: { 200: envelopeSchema(buyerProfileSchema) } },
    },
    async (request, reply) => {
      reply.ok(toProfile(currentBuyer(request)));
    }
  );

  app.patch(
    "/me",
    {
      preHandler: auth.requireBuyer,
      schema: { body: profilePatchSchema, response: { 200: envelopeSchema(buyerProfileSchema) } },
    },
    async (request, reply) => {
      reply.ok(await service.updateProfile(currentBuyer(request), request.body), {
        message: "Profil disimpan",
      });
    }
  );

  app.post(
    "/me/identities/verify",
    {
      preHandler: auth.requireBuyer,
      schema: {
        body: identityVerifySchema,
        response: { 200: envelopeSchema(identityVerifyResultSchema) },
      },
    },
    async (request, reply) => {
      reply.ok(await linkIdentity(db, service, currentBuyer(request), request.body), {
        message: "Akun diperbarui",
      });
    }
  );
};
