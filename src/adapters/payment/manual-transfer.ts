import { AppError } from "@mono/server-kit";
import type { BankTransfer } from "../../db/schema/index.js";
import { formatRupiah } from "../../features/vouchers/service.js";
import type { PaymentGateway } from "../../ports/payment.js";

export const MESSAGES_PAYMENT = {
  checkoutPayable: "Pembayaran gabungan belum tersedia",
} as const;

/** What the buyer is told to do; the seller confirms the transfer in the back-office. */
export function transferInstructions(bank: BankTransfer | null, amount: number): string {
  if (!bank)
    return `Penjual akan menghubungi Anda untuk pembayaran sebesar ${formatRupiah(amount)}`;
  return `Transfer ke ${bank.bank} ${bank.account_number} a.n. ${bank.account_name} sebesar ${formatRupiah(amount)}`;
}

/** No gateway: the buyer gets bank details, the seller confirms by hand. No webhooks. */
export function createManualTransferProvider(): PaymentGateway {
  return {
    method: "manual_transfer",
    async createPayment({ shop, payable, amount }) {
      if (payable.kind !== "order") throw new AppError(422, MESSAGES_PAYMENT.checkoutPayable);
      return {
        instructions: transferInstructions(shop.bankTransfer, amount),
        externalRef: payable.id,
        status: "pending",
      };
    },
  };
}
