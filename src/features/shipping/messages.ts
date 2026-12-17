import { MESSAGES_BITESHIP } from "../../adapters/shipping/biteship.js";
import type { BookFailure } from "../../ports/courier.js";

export const MESSAGES_SHIPPING = {
  unavailable: "Pengiriman lewat kurir belum tersedia",
  notConnected: "Hubungkan Biteship dulu di Pengaturan",
  liveOnly: "Coba ongkir hanya untuk kunci uji coba Biteship",
  cannotQuote: "Ongkir belum bisa dihitung, coba lagi sebentar",
  tooSoon: "Biteship belum menjawab. Tunggu 10 menit sejak kurir dipesan, lalu coba lagi.",
  checking: "Sedang dicek ke Biteship. Tunggu sebentar.",
  notBookable: "Kurir hanya bisa dipesan untuk pesanan toko sendiri yang sudah dibayar",
  noPostalCode: "Kode pos pembeli belum lengkap, jadi kurir tidak bisa dipesan",
  courierBooked: "Kurir sudah dipesan. Batalkan kurir dulu.",
  noCourier: "Belum ada kurir untuk pesanan ini",
  otherCourier: "Nomor itu bukan kurir untuk pesanan ini. Cek lagi di dasbor Biteship.",
  tooLate: MESSAGES_BITESHIP.tooLate,
  badWebhook: "Webhook tidak dikenali",
} as const;

/** Why a courier was not booked, and what the seller can do about it. */
export const BOOK_MESSAGES: Record<BookFailure, string> = {
  balance: "Saldo Biteship tidak cukup. Isi saldo dulu, lalu coba lagi.",
  limit: "Batas pesanan bulanan Biteship sudah habis. Naikkan paket Biteship.",
  plan: "Fitur ini belum ada di paket Biteship toko.",
  key: "Kunci Biteship ditolak. Hubungkan ulang di Pengaturan.",
  unavailable:
    "Biteship menolak layanan ini. Pilih layanan lain, atau pastikan Order API sudah aktif di akun Biteship toko.",
};
