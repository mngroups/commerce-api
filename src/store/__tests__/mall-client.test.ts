import { createMallGuard, MALL_CLIENT_HEADER } from "../mall-client.js";

const A = "a".repeat(32);
const B = "b".repeat(40);
const req = (value?: string) =>
  ({ headers: value === undefined ? {} : { [MALL_CLIENT_HEADER]: value } }) as never;

describe("mall client guard", () => {
  const guard = createMallGuard([A, B]);

  it("accepts either rotated secret", async () => {
    await expect(guard(req(A))).resolves.toBeUndefined();
    await expect(guard(req(B))).resolves.toBeUndefined();
  });

  it("rejects a missing header, a wrong value, and a wrong value of the right length", async () => {
    for (const value of [undefined, "nope", "c".repeat(32)]) {
      await expect(guard(req(value))).rejects.toMatchObject({ code: 401 });
    }
  });
});
