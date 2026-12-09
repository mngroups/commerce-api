/** URL-safe ASCII slug, `-` separated, at most 60 chars; "produk" when nothing is left. */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "produk";
}

/** `base`, or `base-2`, `base-3`, … whichever `taken` says is free. */
export async function uniqueSlug(
  taken: (slug: string) => Promise<boolean>,
  base: string
): Promise<string> {
  if (!(await taken(base))) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 60 - suffix.length)}${suffix}`;
    if (!(await taken(candidate))) return candidate;
  }
}
