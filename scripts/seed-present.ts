// Makes an existing shop presentable: catalog with photos, full homepage, a month of sample orders.
// Usage: pnpm seed:present <shop-slug>   (safe to run again; replaces the shop's look the first time)
import { presignerFromEnv } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";
import { seedPresent } from "./seed-present-lib.js";
import { uploader } from "./seed-showcase-lib.js";

const slug = process.argv[2];
if (!slug) throw new Error("Pakai: pnpm seed:present <slug-toko>");
const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 1);
try {
  const upload = uploader(presignerFromEnv(env), fetch, "present-media");
  const { created, hidden } = await seedPresent(db, { slug, upload });
  console.log(created.length ? `Dibuat: ${created.join(", ")}` : "Data contoh sudah lengkap");
  if (hidden.length) console.log(`Dijadikan draf: ${hidden.join(", ")}`);
} finally {
  await close();
}
