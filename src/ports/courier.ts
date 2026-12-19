import { AppError } from "@mono/server-kit";

/** Why the aggregator will not quote for this account. `refused`: a code we do not know. */
export type RatesFailure = "balance" | "limit" | "plan" | "key" | "courier" | "refused";

/** The aggregator answered, and the answer was no. Its own code is kept for the log. */
export class RatesRefused extends AppError {
  constructor(
    readonly reason: RatesFailure,
    readonly providerCode: number,
    message: string
  ) {
    super(422, message);
  }
}

/** Who sends or receives a parcel. */
export type CourierContact = {
  name: string;
  phone: string;
  address: string;
  postalCode: string;
  note?: string;
};

export type CourierItem = { name: string; value: number; qty: number; weightGrams: number };

/** One courier service for one route. `cost` is what the buyer pays: never the COD fee. */
export type CourierRate = {
  courierCode: string;
  courierName: string;
  serviceCode: string;
  serviceName: string;
  cost: number;
  etdDays: string;
  cod: boolean;
  codFee: number;
};

/** A booked courier as the aggregator sees it now. `status` is the aggregator's own word. */
export type CourierOrder = {
  id: string;
  referenceId: string | null;
  status: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  price: number;
  codFee: number;
};

export type BookFailure = "balance" | "limit" | "plan" | "key" | "unavailable";

/**
 * `unknown`: no readable answer, or one saying it was booked before, so a courier may or may not
 * be on its way. Never book again by yourself: the aggregator frees a reference once its order is
 * cancelled, and takes the same one twice at the same moment.
 */
export type BookResult =
  | { ok: true; order: CourierOrder }
  | { ok: false; reason: BookFailure }
  | { ok: false; reason: "unknown" };

/**
 * A courier aggregator (Biteship today), called with the shop's own key. Every call leaves the
 * process: never make one inside a database transaction.
 */
export interface CourierAggregator {
  /** Free call. AppError 422 for a refused key, 502 when the aggregator can't be reached. */
  testKey(key: string): Promise<void>;
  /** Empty when no courier serves the route. `RatesRefused` when the account itself is the problem. */
  rates(
    key: string,
    p: {
      origin: string;
      destination: string;
      couriers: string[];
      items: CourierItem[];
      codAmount?: number;
    }
  ): Promise<CourierRate[]>;
  book(
    key: string,
    p: {
      /** Our shipment id, for finding the order again. It does not stop a second booking. */
      referenceId: string;
      origin: CourierContact;
      destination: CourierContact;
      courierCode: string;
      serviceCode: string;
      items: CourierItem[];
      codAmount?: number;
    }
  ): Promise<BookResult>;
  /** AppError 404 for an order this account does not have, 502 without an answer. */
  get(key: string, id: string): Promise<CourierOrder>;
  /** AppError 409 once the parcel was picked up. */
  cancel(key: string, id: string): Promise<void>;
  /**
   * The aggregator's own printable label (a PDF link) for a booked order; null when the
   * account's plan has no label API. AppError 503 while it is still being made, 502 otherwise.
   */
  label(key: string, id: string): Promise<string | null>;
}
