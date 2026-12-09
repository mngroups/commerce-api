import type { DevIssuer } from "@mono/server-kit/dev";
import type { FastifyInstance } from "fastify";
import { type BuildAppOptions, buildApp } from "../app.js";
import type { Notification } from "../ports/notifications.js";
import { createTestDb } from "./db.js";
import { bearer, startTestIssuer, testEnv, tokenFor } from "./helpers.js";

export type Harness = {
  app: FastifyInstance;
  db: Awaited<ReturnType<typeof createTestDb>>["db"];
  mails: Notification[];
  /** Staff auth headers for `SHOP_A` by default. */
  as(
    permissions: string[],
    opts?: { orgId?: string | null; sub?: string }
  ): Promise<Record<string, string>>;
};

/**
 * Registers per-file hooks: one dev issuer per file, a fresh migrated DB + app per test.
 * Read the harness inside tests (`h().app`), never at module load.
 */
export function setupApp(
  envOverrides: Record<string, string> = {},
  appOptions: Partial<Omit<BuildAppOptions, "env" | "db">> = {}
): () => Harness {
  let issuer: DevIssuer;
  let current: Harness & { close(): Promise<void> };
  beforeAll(async () => {
    issuer = await startTestIssuer();
  });
  afterAll(() => issuer.app.close());
  beforeEach(async () => {
    const t = await createTestDb();
    const mails: Notification[] = [];
    const app = await buildApp({
      env: testEnv(issuer.issuer(), envOverrides),
      db: t.db,
      notifier: { send: async (m) => void mails.push(m) },
      ...appOptions,
    });
    current = {
      app,
      db: t.db,
      mails,
      as: async (permissions, opts) => bearer(await tokenFor(issuer, permissions, opts)),
      close: async () => {
        await app.close();
        await t.close();
      },
    };
  });
  afterEach(() => current.close());
  return () => current;
}
