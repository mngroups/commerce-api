// Creates a shop (tenant) for an existing monexa-auth org, with its default channels.
// Usage: pnpm shop:create --org <org-uuid> --slug <slug> --name "<name>" [--domain <host>]
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import { createDb } from "../src/db/client.js";
import { shops } from "../src/db/schema/index.js";
import { loadEnv } from "../src/env.js";
import { createShopsRepository } from "../src/features/shops/repository.js";
import { createShopsService } from "../src/features/shops/service.js";
import { syncsStaffLimits } from "../src/integrations/auth-service.js";
import { createShopsBodyParser } from "./shop-create-args.js";

const { values } = parseArgs({
  options: {
    org: { type: "string" },
    slug: { type: "string" },
    name: { type: "string" },
    domain: { type: "string" },
    // Refused with a message: auth needs a signed-in person to add an owner.
    "owner-email": { type: "string" },
    "owner-name": { type: "string" },
  },
});
const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 1);
try {
  // The single shop of a jual-putus deployment is created here too, before SINGLE_SHOP_ID is set.
  const service = createShopsService(db, createShopsRepository(), {
    syncStaff: syncsStaffLimits(env),
  });
  const shop = await service.create(
    createShopsBodyParser(values),
    { id: "shop:create", name: "shop:create" },
    { trial: true }
  );
  // A jual-putus client is a known client: it skips the trial ("masa awal").
  await db.update(shops).set({ trialGraduatedAt: new Date() }).where(eq(shops.id, shop.id));
  console.log(`Toko dibuat: ${shop.name} (${shop.id}, slug ${shop.slug})`);
} finally {
  await close();
}
