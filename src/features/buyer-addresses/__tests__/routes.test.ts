import { setupApp } from "../../../__tests__/harness.js";
import { storeClient } from "../../../__tests__/store.js";

const SECRET = "m".repeat(40);
const h = setupApp({ MALL_CLIENT_SECRETS: SECRET });
const store = storeClient(h);
const URL = "/store/v1/me/addresses";

const input = (label: string, extra: Record<string, unknown> = {}) => ({
  label,
  recipient: "Ani",
  phone: "081234567890",
  line1: "Jl. Mawar 1",
  district: "Denpasar Barat",
  city: "Denpasar",
  province: "Bali",
  postal_code: "80111",
  ...extra,
});
const add = (headers: Record<string, string>, label: string, extra = {}) =>
  h().app.inject({ method: "POST", url: URL, headers, payload: input(label, extra) });
const list = async (headers: Record<string, string>, url = URL) =>
  (await h().app.inject({ url, headers })).json().data.items as {
    id: string;
    label: string;
    is_default: boolean;
  }[];
const defaults = async (headers: Record<string, string>) =>
  (await list(headers)).filter((a) => a.is_default).map((a) => a.label);

describe("saved addresses", () => {
  it("first address becomes the default", async () => {
    const headers = await store.login("a@x.id");
    const res = await add(headers, "Rumah");
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ label: "Rumah", is_default: true, note: "" });
    await add(headers, "Kantor");
    expect(await defaults(headers)).toEqual(["Rumah"]);
    expect((await list(headers)).map((a) => a.label)).toEqual(["Rumah", "Kantor"]);
  });

  it("setting a new default clears the old one", async () => {
    const headers = await store.login("a@x.id");
    await add(headers, "Rumah");
    await add(headers, "Kantor", { is_default: true });
    expect(await defaults(headers)).toEqual(["Kantor"]);
    const rumah = (await list(headers)).find((a) => a.label === "Rumah");
    const res = await h().app.inject({
      method: "PATCH",
      url: `${URL}/${rumah?.id}`,
      headers,
      payload: { is_default: true, label: "Rumah Baru" },
    });
    expect(res.json().data).toMatchObject({ label: "Rumah Baru", is_default: true });
    expect(await defaults(headers)).toEqual(["Rumah Baru"]);
    expect((await list(headers))[0]?.label).toBe("Rumah Baru");
  });

  it("a partial patch keeps the fields it didn't send", async () => {
    const headers = await store.login("a@x.id");
    const { id } = (
      await add(headers, "Rumah", { note: "pagar hijau", lat: -8.65, lng: 115.216 })
    ).json().data;
    await add(headers, "Kantor", { is_default: true });
    const res = await h().app.inject({
      method: "PATCH",
      url: `${URL}/${id}`,
      headers,
      payload: { label: "Rumah Ibu" },
    });
    expect(res.json().data).toMatchObject({
      label: "Rumah Ibu",
      note: "pagar hijau",
      lat: -8.65,
      lng: 115.216,
      is_default: false,
    });
    expect(await defaults(headers)).toEqual(["Kantor"]);
  });

  it("deleting the default promotes the oldest", async () => {
    const headers = await store.login("a@x.id");
    const first = (await add(headers, "Rumah")).json().data;
    await add(headers, "Kantor");
    await add(headers, "Kos");
    const res = await h().app.inject({ method: "DELETE", url: `${URL}/${first.id}`, headers });
    expect(res.statusCode).toBe(200);
    expect(await defaults(headers)).toEqual(["Kantor"]);
  });

  it("limits a buyer to 20 addresses", async () => {
    const headers = await store.login("a@x.id");
    for (let i = 0; i < 20; i += 1) expect((await add(headers, `A${i}`)).statusCode).toBe(201);
    const res = await add(headers, "A20");
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Maksimal 20 alamat tersimpan");
  });

  it("another buyer's address is 404 for patch and delete", async () => {
    const owner = await store.login("a@x.id");
    const { id } = (await add(owner, "Rumah")).json().data;
    const other = await store.login("b@x.id");
    for (const method of ["PATCH", "DELETE"] as const) {
      const res = await h().app.inject({
        method,
        url: `${URL}/${id}`,
        headers: other,
        ...(method === "PATCH" ? { payload: { label: "x" } } : {}),
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().message).toBe("Alamat tidak ditemukan");
    }
    expect(await list(other)).toEqual([]);
    expect(await list(owner)).toHaveLength(1);
  });

  it("requires a signed-in buyer", async () => {
    expect((await h().app.inject({ url: URL })).statusCode).toBe(401);
  });

  it("lat/lng round-trip as numbers", async () => {
    const headers = await store.login("a@x.id");
    const res = await add(headers, "Rumah", { lat: -8.65, lng: 115.216 });
    expect(res.json().data).toMatchObject({ lat: -8.65, lng: 115.216 });
    const [row] = (await h().app.inject({ url: URL, headers })).json().data.items;
    expect(row).toMatchObject({ lat: -8.65, lng: 115.216 });
  });

  it("the mall reads the same addresses behind its client credential", async () => {
    const headers = await store.login("a@x.id");
    await add(headers, "Rumah");
    const mall = "/store/v1/mall/me/addresses";
    expect((await h().app.inject({ url: mall, headers })).statusCode).toBe(401);
    const items = await list({ ...headers, "x-mall-client": SECRET }, mall);
    expect(items.map((a) => a.label)).toEqual(["Rumah"]);
  });
});
