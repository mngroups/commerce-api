// Docker worker: sweeps expired orders and drains the outbox every WORKER_INTERVAL_MS.
// Run next to the API (same image): `node dist/jobs/worker.js`.
import { setTimeout as sleep } from "node:timers/promises";
import { createDb } from "../db/client.js";
import { loadEnv } from "../env.js";
import { createJobs, notifierFromEnv } from "./runner.js";

const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 2);
const jobs = createJobs({
  db,
  notifier: notifierFromEnv(env),
  storefront: { url: env.STOREFRONT_REVALIDATE_URL, secret: env.STOREFRONT_REVALIDATE_SECRET },
});
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());

while (!stop.signal.aborted) {
  try {
    const expired = await jobs.sweep();
    const delivered = await jobs.outbox();
    if (expired || delivered)
      console.log(JSON.stringify({ msg: "worker tick", expired, delivered }));
  } catch (err) {
    console.error(JSON.stringify({ msg: "worker tick failed", error: String(err) }));
  }
  await sleep(env.WORKER_INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => {});
}
await close();
