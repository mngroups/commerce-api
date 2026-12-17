import { gunzipSync } from "node:zlib";
import { REGIONS_GZ_BASE64 } from "./data.js";

/** A village (desa/kelurahan) with everything an address needs. */
export type Region = {
  /** Kemendagri village code, `xx.xx.xx.xxxx`. */
  code: string;
  village: string;
  district: string;
  /** Kemendagri kecamatan code, `xx.xx.xx`: a shop's `region_code`. */
  district_code: string;
  city: string;
  province: string;
  postal_code: string;
};

type Entry = { region: Region; village: string; district: string; all: string };

const MAX_RESULTS = 20;

/** Lowercase, apostrophes dropped, single spaces: `Ba'u` and `bau` meet. */
const normal = (s: string) => s.toLowerCase().replace(/['’`]/g, "").replace(/\s+/g, " ").trim();

let index: Entry[] | undefined;

/** Read-only and built once per instance from the bundled data; never changes after. */
function villages(): Entry[] {
  if (index) return index;
  const names = new Map<string, string>();
  const rows: string[][] = [];
  for (const line of gunzipSync(Buffer.from(REGIONS_GZ_BASE64, "base64")).toString().split("\n")) {
    const row = line.split("\t");
    names.set(row[0] as string, row[1] as string);
    if (row.length === 3) rows.push(row);
  }
  index = rows.map(([code, village, postal]) => {
    const c = code as string;
    const region: Region = {
      code: c,
      village: village as string,
      district: names.get(c.slice(0, 8)) ?? "",
      district_code: c.slice(0, 8),
      city: names.get(c.slice(0, 5)) ?? "",
      province: names.get(c.slice(0, 2)) ?? "",
      postal_code: postal as string,
    };
    const v = normal(region.village);
    const d = normal(region.district);
    return {
      region,
      village: v,
      district: d,
      all: `${v} ${d} ${normal(region.city)} ${normal(region.province)}`,
    };
  });
  return index;
}

/** Best first: the village's own name, then its kecamatan's, then any other match. */
function rank(e: Entry, query: string): number {
  if (e.village.startsWith(query)) return 0;
  if (e.district.startsWith(query)) return 1;
  return 2;
}

/**
 * Villages whose names (with kecamatan, city and province) hold every word of `q`, or whose
 * postal code starts with `q` when it is 3 to 5 digits. At most 20.
 */
export function searchRegions(q: string): Region[] {
  const query = normal(q);
  if (query.length < 2) return [];
  const all = villages();
  if (/^\d{3,5}$/.test(query)) {
    return all
      .filter((e) => e.region.postal_code.startsWith(query))
      .slice(0, MAX_RESULTS)
      .map((e) => e.region);
  }
  const words = query.split(" ");
  return all
    .filter((e) => words.every((w) => e.all.includes(w)))
    .map((e) => ({ e, r: rank(e, query) }))
    .sort((a, b) => a.r - b.r || a.e.village.localeCompare(b.e.village))
    .slice(0, MAX_RESULTS)
    .map(({ e }) => e.region);
}
