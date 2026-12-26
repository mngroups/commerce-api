import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OPENAPI_ENV } from "../../src/openapi.js";

const built = vi.hoisted(() => ({ count: 0 }));
const outbox = vi.hoisted(() => vi.fn(async () => 0));
const waitUntil = vi.hoisted(() => vi.fn((_work: Promise<unknown>) => {}));

vi.mock("@vercel/functions", () => ({ waitUntil }));

vi.mock("../../src/db/client.js", () => ({
  createDb: () => ({ db: { execute: async () => undefined }, close: async () => {} }),
}));
vi.mock("../../src/app.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app.js")>();
  return {
    ...actual,
    buildApp: async (...args: Parameters<typeof actual.buildApp>) => {
      built.count += 1;
      const app = await actual.buildApp(...args);
      app.jobs.outbox = outbox;
      return app;
    },
  };
});

let server: Server;
let base: string;

beforeAll(async () => {
  Object.assign(process.env, OPENAPI_ENV);
  const { default: handler } = await import("../index.js");
  server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("Vercel handler", () => {
  it("serves the app and builds it once per instance", async () => {
    const first = await fetch(`${base}/health`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ success: true, data: { status: "ok" } });
    const second = await fetch(`${base}/v1/auth/check`);
    expect(second.status).toBe(401);
    expect(built.count).toBe(1);
  });
});

describe("queued mail after a request", () => {
  beforeEach(() => {
    outbox.mockReset().mockResolvedValue(0);
    waitUntil.mockClear();
    vi.stubEnv("VERCEL_ENV", "production");
  });
  afterEach(() => vi.unstubAllEnvs());

  const settled = () => Promise.all(waitUntil.mock.calls.map(([work]) => work));

  it("is delivered right after a write, not at the next scheduled run", async () => {
    await fetch(`${base}/v1/none`, { method: "POST" });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await settled();
    expect(outbox).toHaveBeenCalledTimes(1);
  });

  it("is left alone after a read", async () => {
    await fetch(`${base}/health`);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(outbox).not.toHaveBeenCalled();
  });

  it("is never delivered by a preview, which may share the production database", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    await fetch(`${base}/v1/none`, { method: "POST" });
    expect(waitUntil).not.toHaveBeenCalled();
    expect(outbox).not.toHaveBeenCalled();
  });

  it("keeps the answer when the delivery fails", async () => {
    outbox.mockRejectedValueOnce(new Error("mail server down"));
    const res = await fetch(`${base}/v1/none`, { method: "POST" });
    expect(res.status).toBe(404);
    await expect(settled()).resolves.toBeDefined();
  });
});
