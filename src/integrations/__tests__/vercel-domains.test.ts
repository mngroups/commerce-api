import { storefrontDomainsFromEnv } from "../vercel-domains.js";

const ENV = {
  VERCEL_DOMAINS_TOKEN: "tok",
  VERCEL_STOREFRONT_PROJECT: "omza-storefront",
  VERCEL_TEAM_ID: "team_1",
  PLATFORM_HOST_SUFFIX: ".omza.test",
};
const HOST = "toko-1.omza.test";
const json = (status: number, body: object = {}) => new Response(JSON.stringify(body), { status });

describe("storefrontDomainsFromEnv", () => {
  it("is off unless token, project and host suffix are all set", () => {
    for (const key of [
      "VERCEL_DOMAINS_TOKEN",
      "VERCEL_STOREFRONT_PROJECT",
      "PLATFORM_HOST_SUFFIX",
    ]) {
      expect(storefrontDomainsFromEnv({ ...ENV, [key]: undefined })).toBeNull();
    }
  });

  it("adds the host to the storefront project of the team", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => json(200));
    const domains = storefrontDomainsFromEnv(ENV, fetchFn)!;
    expect(domains.hostOf("toko-1")).toBe(HOST);
    await domains.add(HOST);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://api.vercel.com/v10/projects/omza-storefront/domains?teamId=team_1");
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ name: HOST }) });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
  });

  it("accepts a host the project already has", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(409, { error: { code: "domain_already_in_use" } }))
      .mockResolvedValueOnce(json(200));
    await storefrontDomainsFromEnv(ENV, fetchFn)!.add(HOST);
    expect(fetchFn.mock.calls[1]![0]).toBe(
      `https://api.vercel.com/v9/projects/omza-storefront/domains/${HOST}?teamId=team_1`
    );
  });

  it("throws Vercel's reason, never the token", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(403, { error: { code: "forbidden" } }))
      .mockResolvedValueOnce(json(404));
    const err = await storefrontDomainsFromEnv({ ...ENV, VERCEL_TEAM_ID: undefined }, fetchFn)!
      .add(HOST)
      .catch((e: Error) => e);
    expect((err as Error).message).toBe(`vercel domain ${HOST}: 403 forbidden`);
  });
});
