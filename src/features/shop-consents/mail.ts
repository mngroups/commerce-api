import { REFUND_CONSENT_TEXT } from "@mono/commerce";
import type { ShopRow } from "../../db/schema/index.js";
import { formatLocal } from "../../lib/local-time.js";
import { mailPayload } from "../mail/content.js";

export type ConsentChange = {
  kind: "accepted" | "withdrawn";
  version: string;
  name: string;
  at: Date;
  /** The exact text the consent was given to, kept in the event so a later release cannot change it. */
  text: string;
};

/** The `shop.consent_changed` event as it is stored. */
export function consentEventPayload(c: ConsentChange): Record<string, unknown> {
  return { ...c, at: c.at.toISOString() };
}

/** The confirmation mail on accept and on withdraw: the full text, version, name and time. */
export function consentMail(
  c: ConsentChange,
  shop: Pick<ShopRow, "timezone">,
  to: string
): ReturnType<typeof mailPayload> {
  const accepted = c.kind === "accepted";
  const when = formatLocal(c.at, shop.timezone);
  return mailPayload(
    to,
    accepted ? "Persetujuan pengembalian dana disimpan" : "Persetujuan pengembalian dana ditarik",
    {
      title: accepted ? "Persetujuan disimpan" : "Persetujuan ditarik",
      intro: accepted
        ? "Toko Anda menyetujui pengembalian dana otomatis. Simpan email ini sebagai bukti."
        : "Persetujuan pengembalian dana otomatis ditarik. Toko hanya menerima bayar di tempat (COD). Pesanan yang sudah dibayar sebelumnya tetap mengikuti persetujuan ini.",
      rows: [
        { label: "Versi", value: c.version },
        { label: accepted ? "Disetujui oleh" : "Ditarik oleh", value: c.name },
        { label: "Waktu", value: when },
      ],
      note: (c.text || REFUND_CONSENT_TEXT).replaceAll("**", ""),
    }
  );
}
