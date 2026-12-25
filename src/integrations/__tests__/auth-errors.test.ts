import { AppError } from "@mono/server-kit";
import { askAuth, MESSAGES_AUTH } from "../auth-errors.js";
import { AuthServiceError } from "../auth-service.js";

const fail = (err: unknown, onUnavailable?: (err: unknown) => void) =>
  askAuth(Promise.reject(err), onUnavailable).catch((e: unknown) => e);

describe("askAuth", () => {
  it("answers what auth answered", async () => {
    await expect(askAuth(Promise.resolve(1))).resolves.toBe(1);
  });

  it.each([403, 404, 409, 422])(
    "passes a %i refusal on with its copy and reason",
    async (status) => {
      const warn = vi.fn();
      const err = await fail(
        new AuthServiceError("x", { status, reason: "member_limit", publicMessage: "Penuh" }),
        warn
      );
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({
        code: status,
        message: "Penuh",
        data: { reason: "member_limit" },
      });
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it("uses the generic refusal copy when auth gives none", async () => {
    const err = await fail(new AuthServiceError("x", { status: 422 }));
    expect(err).toMatchObject({ code: 422, message: MESSAGES_AUTH.refused });
  });

  it("turns anything else from auth into 503, keeping the cause and telling the caller", async () => {
    const cause = new AuthServiceError("down", { status: 500 });
    const warn = vi.fn();
    const err = await fail(cause, warn);
    expect(err).toMatchObject({ code: 503, message: MESSAGES_AUTH.unavailable, cause });
    expect(warn).toHaveBeenCalledWith(cause);
  });

  it("leaves other errors alone", async () => {
    const boom = new Error("boom");
    expect(await fail(boom)).toBe(boom);
  });
});
