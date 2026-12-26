import { envelope, errorHandler } from "@mono/server-kit";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { cronRoutes } from "../routes.js";

const SECRET = "test-cron-secret-0001";

async function app() {
  const a = Fastify();
  a.setValidatorCompiler(validatorCompiler);
  a.setSerializerCompiler(serializerCompiler);
  await a.register(envelope);
  await a.register(errorHandler);
  await a.register(cronRoutes, {
    secret: SECRET,
    jobs: {
      sweep: async () => 2,
      outbox: async () => 3,
      billing: async () => 4,
      shipments: async () => 5,
      shopAccessTidy: async () => 6,
      adsSync: async () => 6,
      tick: async () => 10,
    },
  });
  return a;
}

describe("cron routes", () => {
  it.each([
    ["/internal/cron/sweep", 2],
    ["/internal/cron/outbox", 3],
    ["/internal/cron/billing", 4],
    ["/internal/cron/shipments", 5],
    ["/internal/cron/shop-access", 6],
    ["/internal/cron/ads", 6],
    ["/internal/cron/tick", 10],
  ])("%s needs the cron bearer", async (url, processed) => {
    const a = await app();
    expect((await a.inject({ url })).statusCode).toBe(401);
    expect((await a.inject({ url, headers: { authorization: "Bearer wrong" } })).statusCode).toBe(
      401
    );
    const ok = await a.inject({ url, headers: { authorization: `Bearer ${SECRET}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ processed });
    await a.close();
  });
});
