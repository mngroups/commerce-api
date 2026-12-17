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
 * `duplicate`: this reference was booked before; `orderId` names that booking when known. Never
 * book that reference again: it is free once the first booking is cancelled.
 * `unknown`: no readable answer, so the courier may or may not be booked. Never treat it as a
 * failure: book again with the same reference to find out.
 */
export type BookResult =
  | { ok: true; order: CourierOrder }
  | { ok: false; reason: BookFailure }
  | { ok: false; reason: "duplicate"; orderId: string | null }
  | { ok: false; reason: "unknown" };

/**
 * A courier aggregator (Biteship today), called with the shop's own key. Every call leaves the
 * process: never make one inside a database transaction.
 */
export interface CourierAggregator {
  /** Free call. AppError 422 for a refused key, 502 when the aggregator can't be reached. */
  testKey(key: string): Promise<void>;
  /** Empty when no courier serves the route. */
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
      /**
       * Our shipment id. The aggregator refuses a second booking while the first is active, but
       * not at the same moment, nor after a cancel: the caller must keep tries apart.
       */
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
}
