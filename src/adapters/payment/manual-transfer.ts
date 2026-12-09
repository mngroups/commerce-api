import { AppError } from "@mono/server-kit";
import type { BankTransfer } from "../../db/schema/index.js";
import { formatRupiah } from "../../features/vouchers/service.js";
import type { PaymentProvider } from "../../ports/payment.js";

export const MESSAGES_PAYMENT = {
  noWebhook: "Tidak ditemukan",
  checkoutPayable: "Pembayaran gabungan belum tersedia",
} as const;

/** What the buyer is told to do; the seller confirms the transfer in the back-office. */
export function transferInstructions(bank: BankTransfer | null, amount: number): string {
  if (!bank)
    return `Penjual akan menghubungi Anda untuk pembayaran sebesar ${formatRupiah(amount)}`;
  return `Transfer ke ${bank.bank} ${bank.account_number} a.n. ${bank.account_name} sebesar ${formatRupiah(amount)}`;
}

export function createManualTransferProvider(): PaymentProvider {
  return {
    method: "manual_transfer",
    async createPayment({ shop, payable, amount }) {
      if (payable.kind !== "order") throw new AppError(422, MESSAGES_PAYMENT.checkoutPayable);
      return {
        instructions: transferInstructions(shop.bankTransfer, amount),
        externalRef: payable.number,
      };
    },
    async parseWebhook() {
      throw new AppError(404, MESSAGES_PAYMENT.noWebhook);
    },
  };
}
