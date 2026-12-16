import type { BookFailure } from "../../ports/courier.js";

export const MESSAGES_SHIPPING = {
  unavailable: "Pengiriman lewat kurir belum tersedia",
  notConnected: "Hubungkan Biteship dulu di Pengaturan",
  liveOnly: "Coba ongkir hanya untuk kunci uji coba Biteship",
  cannotQuote: "Ongkir belum bisa dihitung, coba lagi sebentar",
  checking: "Sedang dicek ke Biteship. Tunggu sebentar.",
} as const;

/** Why a courier was not booked, and what the seller can do about it. */
export const BOOK_MESSAGES: Record<BookFailure, string> = {
  balance: "Saldo Biteship tidak cukup. Isi saldo dulu, lalu coba lagi.",
  limit: "Batas pesanan bulanan Biteship sudah habis. Naikkan paket Biteship.",
  plan: "Fitur ini belum ada di paket Biteship toko.",
  key: "Kunci Biteship ditolak. Hubungkan ulang di Pengaturan.",
  unavailable: "Layanan kurir ini tidak tersedia. Pilih layanan lain.",
};
