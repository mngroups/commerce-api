import { AuthServiceError, createAuthService } from "../auth-service.js";

const ORG = "00000000-0000-4000-8000-00000000000a";
const SECRET = "very-secret";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Call = { url: string; init: RequestInit };

/** Answers the token request, then `reply` for the service call. */
function setup(
  reply: () => Response | Promise<Response>,
  token = () => json({ access_token: "t" })
) {
  const calls: Call[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return url.endsWith("/token") ? token() : reply();
  }) as typeof fetch;
  const auth = createAuthService({
    issuer: "https://auth.example/oidc/",
    clientId: "commerce",
    clientSecret: SECRET,
    fetch: fake,
    timeoutMs: 50,
  });
  return { auth, calls };
}
const failure = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(AuthServiceError);
  expect(String(err)).not.toContain(SECRET);
  return err as AuthServiceError;
};

describe("auth service client", () => {
  it("sends the limit with a token that carries only the scope it needs", async () => {
    const { auth, calls } = setup(() => json({ data: { max_members: 5, used: 3 } }));
    const limit = { max_members: 5, upgrade_hint: "Naik paket" };
    expect(await auth.setMemberLimit(ORG, limit)).toEqual({ used: 3 });
    const [token, put] = calls as [Call, Call];
    expect(token.url).toBe("https://auth.example/oidc/token");
    expect(new Headers(token.init.headers).get("authorization")).toBe(
      `Basic ${Buffer.from(`commerce:${SECRET}`).toString("base64")}`
    );
    expect(String(token.init.body)).toBe("grant_type=client_credentials&scope=members%3Alimit");
    expect([put.init.method, put.url]).toEqual([
      "PUT",
      `https://auth.example/api/service/orgs/${ORG}/member-limit`,
    ]);
    expect(new Headers(put.init.headers).get("authorization")).toBe("Bearer t");
    expect(JSON.parse(String(put.init.body))).toEqual(limit);
  });

  it("reads the limit and the members in use", async () => {
    const { auth, calls } = setup(() => json({ data: { max_members: null, used: 2 } }));
    expect(await auth.getMemberLimit(ORG)).toEqual({ max_members: null, used: 2 });
    expect(calls[1]?.init.method).toBe("GET");
  });

  it("uses another origin for the service API when one is set", async () => {
    const urls: string[] = [];
    const auth = createAuthService({
      issuer: "https://auth.example/oidc",
      adminBaseUrl: "http://localhost:4000/",
      clientId: "c",
      clientSecret: SECRET,
      fetch: (async (url: string) => {
        urls.push(url);
        return json({ access_token: "t", data: { max_members: 1, used: 1 } });
      }) as typeof fetch,
    });
    await auth.getMemberLimit(ORG);
    expect(urls[1]).toBe(`http://localhost:4000/api/service/orgs/${ORG}/member-limit`);
  });

  it("tells the status of a refused call, but not of a refused token", async () => {
    const missing = setup(() => json({ message: "x" }, 404));
    expect((await failure(missing.auth.getMemberLimit(ORG))).status).toBe(404);
    const noToken = setup(
      () => json({}),
      () => json({ error: "invalid_client" }, 404)
    );
    expect((await failure(noToken.auth.getMemberLimit(ORG))).status).toBeUndefined();
    expect(noToken.calls).toHaveLength(1);
  });

  it("fails on an answer it cannot read", async () => {
    expect(
      (await failure(setup(() => new Response("<html>")).auth.getMemberLimit(ORG))).status
    ).toBe(undefined);
    await failure(setup(() => json({ data: {} })).auth.getMemberLimit(ORG));
  });

  it("gives up at one deadline for token and call together", async () => {
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const auth = createAuthService({
      issuer: "https://auth.example/oidc",
      clientId: "c",
      clientSecret: SECRET,
      fetch: hang as typeof fetch,
      timeoutMs: 20,
    });
    expect((await failure(auth.getMemberLimit(ORG))).status).toBeUndefined();

    const signals: unknown[] = [];
    const shared = createAuthService({
      issuer: "https://auth.example/oidc",
      clientId: "c",
      clientSecret: SECRET,
      fetch: (async (_url: string, init: RequestInit) => {
        signals.push(init.signal);
        return json({ access_token: "t", data: { max_members: 1, used: 1 } });
      }) as typeof fetch,
    });
    await shared.getMemberLimit(ORG);
    expect(signals[0]).toBe(signals[1]);
  });
});

describe("managing members", () => {
  const MEMBER = {
    user_id: "u1",
    name: "Budi",
    email: "budi@x.com",
    roles: [{ id: "r1", name: "Kasir" }],
    active: true,
    can_reset_password: true,
  };

  it("asks for the manage scope and names the actor", async () => {
    const { auth, calls } = setup(() =>
      json({ data: { member: MEMBER, created: true, temporary_password: "Rahasia-1" } })
    );
    const input = { email: "budi@x.com", name: "Budi", role_ids: ["r1"] };
    expect(await auth.addMember(ORG, "boss", input)).toEqual({
      member: MEMBER,
      created: true,
      temporary_password: "Rahasia-1",
    });
    expect(String(calls[0]?.init.body)).toContain("scope=members%3Amanage");
    expect([calls[1]?.init.method, calls[1]?.url]).toEqual([
      "POST",
      `https://auth.example/api/service/orgs/${ORG}/members`,
    ]);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ ...input, actor_user_id: "boss" });
  });

  it("uses one path per change", async () => {
    const { auth, calls } = setup(() => json({ data: MEMBER }));
    await auth.setMemberRoles(ORG, "boss", "u1", ["r1"]);
    await auth.setMemberActive(ORG, "boss", "u1", false);
    await auth.setMemberActive(ORG, "boss", "u1", true);
    const sent = calls
      .filter((c) => !c.url.endsWith("/token"))
      .map((c) => [c.init.method, c.url.split(ORG)[1], JSON.parse(String(c.init.body))]);
    expect(sent).toEqual([
      ["PUT", "/members/u1/roles", { actor_user_id: "boss", role_ids: ["r1"] }],
      ["POST", "/members/u1/deactivate", { actor_user_id: "boss" }],
      ["POST", "/members/u1/activate", { actor_user_id: "boss" }],
    ]);
  });

  it("carries auth's own message and reason when it refuses", async () => {
    const { auth } = setup(() =>
      json({ message: "Batas 5 staf sudah tercapai", data: { reason: "member_limit" } }, 403)
    );
    expect(await failure(auth.listMembers(ORG))).toMatchObject({
      status: 403,
      reason: "member_limit",
      publicMessage: "Batas 5 staf sudah tercapai",
    });
  });

  it("never repeats an answer it could not read, which may hold a password", async () => {
    const { auth } = setup(() => json({ data: { temporary_password: { v: "Rahasia-1" } } }));
    const err = await failure(auth.resetMemberPassword(ORG, "boss", "u1"));
    expect(JSON.stringify([err.message, err, err.stack])).not.toContain("Rahasia-1");
  });

  it("lists the orgs without an org in the path, with the orgs:read scope", async () => {
    const items = [{ id: ORG, name: "Toko Budi", slug: "toko-budi" }];
    const { auth, calls } = setup(() => json({ data: { items } }));
    expect(await auth.listOrgs()).toEqual(items);
    const [token, get] = calls as [Call, Call];
    expect(String(token.init.body)).toBe("grant_type=client_credentials&scope=orgs%3Aread");
    expect([get.init.method, get.url]).toEqual(["GET", "https://auth.example/api/service/orgs"]);
  });
});
