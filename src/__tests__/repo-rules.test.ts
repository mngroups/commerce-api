import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const src = join(import.meta.dirname, "..");

/** Every `.ts` file under `dir`, tests included unless `skipTests`. */
function allTs(dir: string, skipTests = false): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      return skipTests && entry === "__tests__" ? [] : allTs(path, skipTests);
    }
    return entry.endsWith(".ts") ? [path] : [];
  });
}

function files(dir: string, name: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === "__tests__" ? [] : files(path, name);
    return entry === name ? [path] : [];
  });
}

describe("repo rules (see CLAUDE.md)", () => {
  it("services never import Fastify", () => {
    const offenders = files(join(src, "features"), "service.ts").filter((file) =>
      /(?:from|import)\s*"fastify[^"]*"/.test(readFileSync(file, "utf8"))
    );
    expect(offenders).toEqual([]);
  });

  it("every feature route declares a response schema", () => {
    for (const file of files(join(src, "features"), "routes.ts")) {
      const code = readFileSync(file, "utf8");
      const routes = code.match(/app\.(get|post|put|patch|delete)\(/g) ?? [];
      const responses = code.match(/response:/g) ?? [];
      expect(responses.length, file).toBeGreaterThanOrEqual(routes.length);
      expect(routes.length, file).toBeGreaterThan(0);
    }
  });

  it("never updates or deletes ledger entries", () => {
    const offenders = allTs(src).filter((file) =>
      /\.(update|delete)\(\s*ledgerEntries\s*\)/.test(readFileSync(file, "utf8"))
    );
    expect(offenders).toEqual([]);
  });

  it("changes stock totals only in the stock feature", () => {
    const stock = join(src, "features", "stock");
    const offenders = allTs(src, true).filter(
      (file) =>
        !file.startsWith(stock) &&
        /\.set\(\s*\{\s*(onHand|reserved)\b/.test(readFileSync(file, "utf8"))
    );
    expect(offenders).toEqual([]);
  });

  it("explains every withSystem call (RLS off) with a `// system:` comment above it", () => {
    const offenders = allTs(src, true).flatMap((file) => {
      const lines = readFileSync(file, "utf8").split("\n");
      return lines.flatMap((line, i) =>
        /\bwithSystem\(/.test(line) &&
        !/^\s*(export )?(async )?function withSystem/.test(line) &&
        !/^\s*\/\/ system:/.test(lines[i - 1] ?? "")
          ? [`${file}:${i + 1}`]
          : []
      );
    });
    expect(offenders).toEqual([]);
  });

  it("keeps the handbook markers on the key flows", () => {
    expect(readFileSync(join(src, "app.ts"), "utf8")).toContain("#region handbook:app-wiring");
  });
});
