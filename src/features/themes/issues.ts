import { type ThemeManifest, themeManifestSchema } from "@mono/commerce";
import type { z } from "zod";
import { isBuiltin } from "../storefront/themes.js";
import type { ThemeIssue } from "./schema.js";

export const builtinMessage = (id: string) => `"${id}" adalah tema bawaan, pakai id lain`;

/** Ids the admin's own addresses use: /platform/tema/impor is the import page. */
const RESERVED_IDS: readonly string[] = ["impor"];

/** The schema's English contrast message: "<fg> needs a contrast of 4.5:1 on <bg>". */
const CONTRAST = / on (\w+)$/;

/** What is wrong with one field, for the operator who has to fix the file. */
function messageOf(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "unrecognized_keys":
      return `Kolom tidak dikenal: ${issue.keys.join(", ")}`;
    case "invalid_value":
      return `Pilih salah satu: ${issue.values.join(", ")}`;
    case "invalid_type":
      return issue.message.endsWith("received undefined") ? "Wajib diisi" : "Jenis isian salah";
    case "too_small":
      return "Wajib diisi";
    case "too_big":
      return `Maksimal ${issue.maximum} karakter`;
    case "invalid_format":
      return issue.path[0] === "id"
        ? "Id 3–40 huruf kecil, angka, dan tanda -, diawali huruf"
        : "Format warna harus #rrggbb";
    default: {
      const on = CONTRAST.exec(issue.message)?.[1];
      return on ? `Kontras dengan ${on} kurang dari 4,5:1` : issue.message;
    }
  }
}

/** The manifest when an operator may store it, else every reason why not. */
export function readManifest(
  raw: unknown
): { theme: ThemeManifest; issues: [] } | { theme: null; issues: ThemeIssue[] } {
  const parsed = themeManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      theme: null,
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: messageOf(i) })),
    };
  }
  if (isBuiltin(parsed.data.id))
    return { theme: null, issues: [{ path: "id", message: builtinMessage(parsed.data.id) }] };
  if (RESERVED_IDS.includes(parsed.data.id))
    return { theme: null, issues: [{ path: "id", message: "Id ini dicadangkan, pakai id lain" }] };
  return { theme: parsed.data, issues: [] };
}
