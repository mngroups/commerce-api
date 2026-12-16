// Docker worker: sweeps expired orders and drains the outbox every WORKER_INTERVAL_MS;
// runs the billing job (drafts + overdue rules) at most once per BILLING_INTERVAL_MS.
// Run next to the API (same image): `node dist/jobs/worker.js`.
import { setTimeout as sleep } from "node:timers/promises";
import { createDb } from "../db/client.js";
import { loadEnv } from "../env.js";
import { authServiceFromEnv, syncsStaffLimits } from "../integrations/auth-service.js";
import { createJobs, notifierFromEnv, shouldRunBilling } from "./runner.js";

const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 2);
const line = (level: string) => (obj: object, msg: string) =>
  console.error(
    JSON.stringify({ level, msg, ...obj, err: String((obj as { err?: unknown }).err ?? "") })
  );
const jobs = createJobs({
  db,
  notifier: notifierFromEnv(env),
  log: { warn: line("warn"), error: line("error") },
  storefront: { url: env.STOREFRONT_REVALIDATE_URL, secret: env.STOREFRONT_REVALIDATE_SECRET },
  auth: syncsStaffLimits(env) ? authServiceFromEnv(env) : undefined,
});
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
let lastBilling: number | null = null;

while (!stop.signal.aborted) {
  try {
    const expired = await jobs.sweep();
    const delivered = await jobs.outbox();
    let billed = 0;
    if (shouldRunBilling(lastBilling, Date.now(), env.BILLING_INTERVAL_MS)) {
      lastBilling = Date.now();
      billed = await jobs.billing();
    }
    if (expired || delivered || billed)
      console.log(JSON.stringify({ msg: "worker tick", expired, delivered, billed }));
  } catch (err) {
    console.error(JSON.stringify({ msg: "worker tick failed", error: String(err) }));
  }
  await sleep(env.WORKER_INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => {});
}
await close();
