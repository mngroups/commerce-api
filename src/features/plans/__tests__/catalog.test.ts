import { PLAN_FEATURE_KEYS } from "@mono/commerce";
import { z } from "zod";
import { planLimitsSchema } from "../schema.js";

/** Every limit that is a plain on/off switch is a plan feature, and the catalog names only those. */
const booleanLimitKeys = Object.entries(planLimitsSchema.shape)
  .filter(([, field]) => {
    const inner = field instanceof z.ZodDefault ? field.unwrap() : field;
    return inner instanceof z.ZodBoolean;
  })
  .map(([key]) => key);

describe("plan feature catalog", () => {
  it("has an entry for every boolean plan limit", () => {
    expect(booleanLimitKeys.filter((k) => !(PLAN_FEATURE_KEYS as string[]).includes(k))).toEqual(
      []
    );
  });

  it("names only boolean plan limits", () => {
    expect(PLAN_FEATURE_KEYS.filter((k) => !booleanLimitKeys.includes(k))).toEqual([]);
  });
});
