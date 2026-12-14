import { sql } from "drizzle-orm";
import { products } from "../../db/schema/index.js";

/**
 * The searchable text of a product. Must stay identical to `products_search_idx` in
 * `src/db/schema/catalog.ts`, or Postgres won't use the index.
 */
export const PRODUCT_TSVECTOR = sql`to_tsvector('simple', coalesce(${products.name}, '') || ' ' || coalesce(${products.description}, ''))`;

/** Ranking only (computed for matches): a name hit counts more than a description hit. */
export const PRODUCT_RANK_VECTOR = sql`setweight(to_tsvector('simple', coalesce(${products.name}, '')), 'A') || setweight(to_tsvector('simple', coalesce(${products.description}, '')), 'B')`;

const MAX_WORDS = 8;

/**
 * A buyer's search as a prefix tsquery (`kaos:* & polos:*`). Only letters and digits survive,
 * so tsquery operators can't reach Postgres; null when nothing is left (no search).
 */
export function toPrefixQuery(raw: string): string | null {
  const words = raw
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
  return words.length ? words.map((w) => `${w}:*`).join(" & ") : null;
}
