/** The CSV writer of every seller download: comma separated, CRLF lines. */

/** Put first in a file, so Excel reads it as UTF-8. */
export const CSV_BOM = "\uFEFF";

export type CsvValue = string | number | null;

/**
 * One cell. Text a spreadsheet would run as a formula is defused with `'`; a number we write is
 * never text, so it stays plain. Quoted when needed.
 */
export function csvCell(value: CsvValue): string {
  let s = value === null ? "" : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  // `;` too: a spreadsheet splitting on it would start a new, unguarded cell there.
  return /[",;\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export const csvRow = (cells: CsvValue[]): string => `${cells.map(csvCell).join(",")}\r\n`;
