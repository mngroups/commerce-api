# Commerce API: agent guide

Fastify 5 backend on `@mono/server-kit` (read its README for the plugin options). ESM, TypeScript (NodeNext), Node 24, pnpm 10.33.0. Postgres via Drizzle. See `README.md` for setup.

## Commands

| Command              | What it does                                         |
| -------------------- | ---------------------------------------------------- |
| `pnpm test:coverage` | Vitest with PGlite (no Docker). **80%** enforced     |
| `pnpm typecheck`     | `tsc --noEmit`                                       |
| `pnpm lint`          | Biome                                                |
| `pnpm db:generate`   | New migration from `src/db/schema/`                  |
| `pnpm openapi`       | Regenerate `openapi/openapi.json` (a test checks it) |
| `pnpm seed:demo`     | Idempotent demo shop "Toko Contoh"                   |

## Rules

- Features follow routes → service → repository under `src/features/<name>/`.
  - Services never import Fastify. Repositories hold queries only. A test enforces this.
- Every route declares Zod request **and** response schemas.
- Handlers call `reply.ok(...)` and never `return reply.ok(...)` (it's a type error with a response schema). The exception: a streamed response must `return reply`. Expected failures throw the kit's `AppError` with Indonesian copy.
- Never re-implement what the kit owns:
  - envelope;
  - status mapping (401/403/422/503);
  - auth;
  - RBAC.

  Guard routes with `app.requirePermission(PERMISSIONS.x)`, adding the string to `src/permissions.ts` first.
- No in-memory state across requests. Background work happens **only** through `src/jobs/` (transactional outbox + expiry sweep), run by the worker on Docker or the `/internal/cron/*` routes on Vercel (plus an outbox drain after each write, in `api/index.ts`). Never start timers in request code.
- Never call a courier or payment provider inside a database transaction. A courier's state reaches an order only through `src/features/shipping/apply.ts`.
- Every shop-owned table has `shop_id`; a shop belongs to one monexa-auth org (`shops.org_id`), and one org can own many shops. Seller code gets the active shop from `await shopCallerOf(request)` (the `X-Omza-Shop` header, checked against the caller's org and shop access) and runs queries inside `withShop(db, shopId, fn)`, which also turns on Postgres RLS. Another shop's row answers 404.
  - `withSystem` (RLS off) only for platform-wide tables or cross-shop flows. Put a `// system: <why>` comment on the line above each call, and name the shop explicitly in every query inside it. A test enforces the comment.
- Store API routes (`/store/v1`) register inside `src/store/scope.ts`, which marks them public to the staff JWT hook. Buyers authenticate with `authorization: Buyer <token>`.
- Order status changes only through `transitionOrder`; payment only through `confirmPaid` (idempotent).
- Money is integer rupiah (`bigint`, `mode: "number"`). `ledger_entries` is append-only.
- Stock changes only through `recordMovement` in `src/features/stock/`: `on_hand`/`reserved` and a `stock_movements` row change together.
- Product, price, stock and order-status changes `enqueue` an outbox row in the same transaction.
- Migrations never run at boot. Never edit `src/db/migrations` by hand.
- Private registry auth lives only in `scripts/write-npmrc.sh`. Never hard-code GitLab project IDs or tokens.
- Keep the `// #region handbook:*` markers. The Monexa handbook embeds them.

Design: `../docs/superpowers/specs/2026-12-09-commerce-platform-design.md`. Deploy: `docs/deploy.md`. Where it differs from the template's rules (coverage, background jobs), this file and the design win.
