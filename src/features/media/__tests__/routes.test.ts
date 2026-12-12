import type { DevIssuer } from "@mono/server-kit/dev";
import type { FastifyInstance } from "fastify";
import { okDb, startTestIssuer, testEnv } from "../../../__tests__/helpers.js";
import { buildApp } from "../../../app.js";

const UUID = "0b9d7c1e-4f2a-4c3b-9a8d-1e2f3a4b5c6d";
const presignDownload = vi.fn(async ({ key }: { key: string }) => ({
  url: `https://b2.test/bucket/${key}?X-Amz-Signature=abc`,
  expires_in: 3600,
}));

let issuer: DevIssuer;
let app: FastifyInstance;

beforeAll(async () => {
  issuer = await startTestIssuer();
  app = await buildApp({
    env: testEnv(issuer.issuer()),
    db: okDb as never,
    presigner: { presign: vi.fn(), presignDownload, stat: vi.fn() } as never,
  });
});
afterAll(async () => {
  await app.close();
  await issuer.app.close();
});
beforeEach(() => {
  presignDownload.mockClear();
});

const get = (url: string) => app.inject({ method: "GET", url });

describe("GET /media/uploads/:uuid/:name", () => {
  it("redirects anyone to a signed read of the private object, cacheable below its expiry", async () => {
    const res = await get(`/media/uploads/${UUID}/kaos-hitam.jpg`);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(
      `https://b2.test/bucket/uploads/${UUID}/kaos-hitam.jpg?X-Amz-Signature=abc`
    );
    expect(res.headers["cache-control"]).toBe("public, max-age=3000");
    expect(presignDownload).toHaveBeenCalledWith({
      key: `uploads/${UUID}/kaos-hitam.jpg`,
      filename: "kaos-hitam.jpg",
      expiresInSeconds: 3600,
    });
  });

  it("lets other origins embed it: the admin and storefronts show it in an <img>", async () => {
    const res = await get(`/media/uploads/${UUID}/kaos-hitam.jpg`);
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
  });

  it.each([
    ["a key outside uploads/", `/media/other/${UUID}/a.jpg`, 404],
    ["a folder that is not a uuid", "/media/uploads/not-a-uuid/a.jpg", 404],
    ["a name with characters the uploader never writes", `/media/uploads/${UUID}/a%20b.jpg`, 404],
    ["a deeper path", `/media/uploads/${UUID}/x/a.jpg`, 404],
    // Fastify's own 100-character parameter limit answers first.
    ["a name longer than 100 characters", `/media/uploads/${UUID}/${"a".repeat(101)}`, 414],
  ])("refuses %s without signing anything", async (_case, url, status) => {
    const res = await get(url);
    expect(res.statusCode).toBe(status);
    expect(presignDownload).not.toHaveBeenCalled();
  });
});
