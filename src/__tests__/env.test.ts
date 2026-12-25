import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { loadEnv } from "../env.js";

const minimal = {
  DATABASE_URL: "postgres://monexa:monexa@localhost:5432/monexa",
  AUTH_MODE: "credentials",
  AUTH_ISSUER: "http://localhost:9000",
  AUTH_CLIENT_ID: "monexa-app",
  AUTH_CLIENT_SECRET: "dev-secret",
  S3_BUCKET: "monexa-dev",
  S3_REGION: "us-east-1",
  CRON_SECRET: "a-cron-secret-of-16+",
};

describe("loadEnv (jobs and mail)", () => {
  it("defaults the worker interval and sender", () => {
    expect(loadEnv(minimal)).toMatchObject({
      WORKER_INTERVAL_MS: 5000,
      MAIL_FROM: "Monexa <no-reply@monexa.id>",
    });
  });

  it("requires a cron secret of at least 16 characters", () => {
    const { CRON_SECRET: _, ...rest } = minimal;
    expect(() => loadEnv(rest)).toThrow(/CRON_SECRET/);
    expect(() => loadEnv({ ...minimal, CRON_SECRET: "short" })).toThrow(/CRON_SECRET/);
  });

  it("requires SMTP_URL in production", () => {
    expect(() => loadEnv({ ...minimal, NODE_ENV: "production" })).toThrow(/SMTP_URL/);
    expect(() =>
      loadEnv({ ...minimal, NODE_ENV: "production", SMTP_URL: "smtp://u:p@mail:587" })
    ).not.toThrow();
  });
});

describe("loadEnv", () => {
  it("applies defaults to a minimal env", () => {
    const env = loadEnv(minimal);
    expect(env).toMatchObject({
      NODE_ENV: "development",
      PORT: 8080,
      LOG_LEVEL: "info",
      DB_POOL_MAX: 10,
      AUTH_REDIRECT_URIS: [],
      CORS_ORIGINS: [],
      RATE_LIMIT_MAX: 300,
      LOGIN_RATE_LIMIT_MAX: 10,
      TRUST_PROXY: false,
      S3_FORCE_PATH_STYLE: false,
      SHOP_ACCESS_ENFORCED: false,
      UPLOAD_MAX_BYTES: 10485760,
      UPLOAD_ALLOWED_TYPES: ["application/pdf", "image/jpeg", "image/png"],
    });
  });

  it("trims list entries and drops empty ones", () => {
    const env = loadEnv({
      ...minimal,
      AUTH_REDIRECT_URIS: " http://a/cb , ,http://b/cb,",
      CORS_ORIGINS: "http://localhost:3000, ",
      UPLOAD_ALLOWED_TYPES: "image/png ,,",
    });
    expect(env.AUTH_REDIRECT_URIS).toEqual(["http://a/cb", "http://b/cb"]);
    expect(env.CORS_ORIGINS).toEqual(["http://localhost:3000"]);
    expect(env.UPLOAD_ALLOWED_TYPES).toEqual(["image/png"]);
  });

  it("parses booleans and numbers from strings", () => {
    const env = loadEnv({
      ...minimal,
      S3_FORCE_PATH_STYLE: "true",
      SHOP_ACCESS_ENFORCED: "true",
      PORT: "3001",
      DB_POOL_MAX: "2",
    });
    expect(env).toMatchObject({
      S3_FORCE_PATH_STYLE: true,
      SHOP_ACCESS_ENFORCED: true,
      PORT: 3001,
      DB_POOL_MAX: 2,
    });
  });

  it("requires S3 credentials as a pair", () => {
    expect(() => loadEnv({ ...minimal, S3_ACCESS_KEY_ID: "minio" })).toThrow(
      /S3_SECRET_ACCESS_KEY: /
    );
    expect(() => loadEnv({ ...minimal, S3_SECRET_ACCESS_KEY: "minio12345" })).toThrow(
      /S3_ACCESS_KEY_ID: /
    );
    expect(() =>
      loadEnv({ ...minimal, S3_ACCESS_KEY_ID: "minio", S3_SECRET_ACCESS_KEY: "minio12345" })
    ).not.toThrow();
  });

  it("names a missing variable without echoing any value", () => {
    const { DATABASE_URL: _omit, ...rest } = minimal;
    let message = "";
    try {
      loadEnv({ ...rest, AUTH_MODE: "magic" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).toContain("AUTH_MODE");
    expect(message).not.toContain("dev-secret");
    expect(message).not.toContain("magic");
  });

  it("treats empty values as unset", () => {
    const env = loadEnv({ ...minimal, AUTH_IDP_HINT: "", AUTH_ORG_HINT: "", PORT: "" });
    expect(env.AUTH_IDP_HINT).toBeUndefined();
    expect(env.AUTH_ORG_HINT).toBeUndefined();
    expect(env.PORT).toBe(8080);
  });

  it("rejects a PAYMENT_CREDENTIALS_KEY that is not 32 bytes", () => {
    expect(() =>
      loadEnv({ ...minimal, PAYMENT_CREDENTIALS_KEY: Buffer.alloc(16).toString("base64") })
    ).toThrow(/PAYMENT_CREDENTIALS_KEY/);
  });

  it("accepts a 32-byte base64 key and a public API url", () => {
    const env = loadEnv({
      ...minimal,
      PAYMENT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
      PUBLIC_API_URL: "https://api.example.com",
    });
    expect(env.PAYMENT_CREDENTIALS_KEY).toBe(Buffer.alloc(32, 7).toString("base64"));
    expect(env.PUBLIC_API_URL).toBe("https://api.example.com");
  });

  it("accepts the committed .env.example", () => {
    const example = parseEnv(readFileSync(join(import.meta.dirname, "../../.env.example"), "utf8"));
    expect(() => loadEnv(example)).not.toThrow();
  });
});

describe("loadEnv (mall client)", () => {
  const a = "a".repeat(32);
  const b = "b".repeat(32);

  it("is unset by default and parses one or two secrets", () => {
    expect(loadEnv(minimal).MALL_CLIENT_SECRETS).toBeUndefined();
    expect(loadEnv({ ...minimal, MALL_CLIENT_SECRETS: `${a}, ${b}` }).MALL_CLIENT_SECRETS).toEqual([
      a,
      b,
    ]);
  });

  it("rejects three secrets or a short one", () => {
    expect(() => loadEnv({ ...minimal, MALL_CLIENT_SECRETS: `${a},${b},${a}` })).toThrow(
      /MALL_CLIENT_SECRETS/
    );
    expect(() => loadEnv({ ...minimal, MALL_CLIENT_SECRETS: "short" })).toThrow(
      /MALL_CLIENT_SECRETS/
    );
  });
});

describe("loadEnv (MN's Xendit account)", () => {
  it("needs both platform keys or neither", () => {
    expect(loadEnv(minimal).PLATFORM_XENDIT_SECRET_KEY).toBeUndefined();
    expect(() => loadEnv({ ...minimal, PLATFORM_XENDIT_SECRET_KEY: "xnd" })).toThrow(
      /PLATFORM_XENDIT_CALLBACK_TOKEN/
    );
    expect(() =>
      loadEnv({
        ...minimal,
        PLATFORM_XENDIT_SECRET_KEY: "xnd",
        PLATFORM_XENDIT_CALLBACK_TOKEN: "t",
      })
    ).not.toThrow();
  });
});

describe("loadEnv (WhatsApp sender)", () => {
  const prod = { ...minimal, NODE_ENV: "production", SMTP_URL: "smtp://u:p@mail:587" };
  it("is unset by default and accepts console outside production", () => {
    expect(loadEnv(minimal).WHATSAPP_SENDER).toBeUndefined();
    expect(loadEnv({ ...minimal, WHATSAPP_SENDER: "console" }).WHATSAPP_SENDER).toBe("console");
  });
  it("WHATSAPP_SENDER=console is refused in production", () => {
    expect(() => loadEnv({ ...prod, WHATSAPP_SENDER: "console" })).toThrow(
      /WHATSAPP_SENDER=console would log sign-in codes in production/
    );
    expect(() => loadEnv(prod)).not.toThrow();
  });
});

describe("loadEnv (couriers)", () => {
  it("keeps sandbox couriers out of checkout unless asked, and never allows them in production", () => {
    expect(loadEnv(minimal).SHIPPING_SANDBOX_CHECKOUT).toBe(false);
    expect(
      loadEnv({ ...minimal, SHIPPING_SANDBOX_CHECKOUT: "true" }).SHIPPING_SANDBOX_CHECKOUT
    ).toBe(true);
    const prod = { ...minimal, NODE_ENV: "production", SMTP_URL: "smtp://u:p@mail:587" };
    expect(() => loadEnv({ ...prod, SHIPPING_SANDBOX_CHECKOUT: "true" })).toThrow(
      /SHIPPING_SANDBOX_CHECKOUT/
    );
    expect(() => loadEnv({ ...prod, SHIPPING_SANDBOX_CHECKOUT: "false" })).not.toThrow();
  });
});

describe("loadEnv (meta ads)", () => {
  const meta = {
    META_APP_ID: "1",
    META_APP_SECRET: "s",
    ADMIN_BASE_URL: "https://admin.omza.id",
    PUBLIC_API_URL: "https://api.omza.id",
  };
  it("needs the app id and secret together", () => {
    expect(() => loadEnv({ ...minimal, ...meta, META_APP_SECRET: undefined })).toThrow(
      /META_APP_SECRET/
    );
    expect(() => loadEnv({ ...minimal, ...meta, META_APP_ID: undefined })).toThrow(/META_APP_ID/);
    expect(() => loadEnv({ ...minimal, ...meta })).not.toThrow();
  });
  it("needs ADMIN_BASE_URL once the app id is set", () => {
    expect(() => loadEnv({ ...minimal, ...meta, ADMIN_BASE_URL: undefined })).toThrow(
      /ADMIN_BASE_URL/
    );
    expect(() => loadEnv(minimal)).not.toThrow();
  });
  it("needs PUBLIC_API_URL once the app id is set", () => {
    const ok = { ...minimal, ...meta, PUBLIC_API_URL: "https://api.omza.id" };
    expect(() => loadEnv(ok)).not.toThrow();
    expect(() => loadEnv({ ...ok, PUBLIC_API_URL: undefined })).toThrow(/PUBLIC_API_URL/);
  });
  it("parses the rollout list", () => {
    expect(loadEnv({ ...minimal, META_ADS_SHOP_IDS: "a, b" }).META_ADS_SHOP_IDS).toEqual([
      "a",
      "b",
    ]);
    expect(loadEnv(minimal).META_ADS_SHOP_IDS).toEqual([]);
  });
});

describe("loadEnv (MN Midtrans client key)", () => {
  it("takes a client key in the server key's mode", () => {
    const env = loadEnv({
      ...minimal,
      PLATFORM_MIDTRANS_SERVER_KEY: "SB-Mid-server-a",
      PLATFORM_MIDTRANS_CLIENT_KEY: "SB-Mid-client-a",
    });
    expect(env.PLATFORM_MIDTRANS_CLIENT_KEY).toBe("SB-Mid-client-a");
  });

  it("refuses a client key whose mode differs from the server key", () => {
    expect(() =>
      loadEnv({
        ...minimal,
        PLATFORM_MIDTRANS_SERVER_KEY: "Mid-server-live",
        PLATFORM_MIDTRANS_CLIENT_KEY: "SB-Mid-client-a",
      })
    ).toThrow(
      /PLATFORM_MIDTRANS_CLIENT_KEY and PLATFORM_MIDTRANS_SERVER_KEY must both be sandbox or both production/
    );
  });

  it("refuses a client key without a server key", () => {
    expect(() => loadEnv({ ...minimal, PLATFORM_MIDTRANS_CLIENT_KEY: "SB-Mid-client-a" })).toThrow(
      /PLATFORM_MIDTRANS_CLIENT_KEY needs PLATFORM_MIDTRANS_SERVER_KEY/
    );
  });
});
