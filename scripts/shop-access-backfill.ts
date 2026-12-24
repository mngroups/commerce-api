// Marks every current org member as org-wide. Run once before SHOP_ACCESS_ENFORCED is switched on.
// Usage: pnpm shop-access:backfill   (safe to repeat)
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";
import { backfillOrgWide } from "../src/features/shops/access-backfill.js";
import { authServiceFromEnv } from "../src/integrations/auth-service.js";

const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 1);
try {
  const { lines } = await backfillOrgWide(db, authServiceFromEnv(env));
  for (const line of lines) console.log(line);
} finally {
  await close();
}
