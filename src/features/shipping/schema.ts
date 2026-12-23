import { z } from "zod";
import {
  BITESHIP_PLANS,
  COD_LIMIT_MAX,
  COD_LIMIT_MIN,
  SHIPMENT_STATUSES,
  SHIPPING_MODES,
} from "../../db/schema/index.js";
import { COURIERS } from "./accounts.js";

const codes = COURIERS.map((c) => c.code);
const postalCode = z
  .string()
  .trim()
  .regex(/^\d{5}$/);

const pickupBody = z.object({
  name: z.string().trim().min(1).max(100),
  phone: z
    .string()
    .trim()
    .regex(/^\+?\d{8,15}$/),
  address: z.string().trim().min(1).max(255),
  postal_code: postalCode,
});
const couriersBody = z
  .array(z.enum(codes))
  .min(1)
  .transform((list) => [...new Set<string>(list)]);

export const connectShippingBodySchema = z.object({
  api_key: z.string().trim().min(1).max(500),
  couriers: couriersBody,
  pickup: pickupBody,
});
const codBody = z.object({
  enabled: z.boolean(),
  limit: z.number().int().min(COD_LIMIT_MIN).max(COD_LIMIT_MAX),
});
export const updateShippingBodySchema = z.object({
  couriers: couriersBody.optional(),
  pickup: pickupBody.optional(),
  cod: codBody.optional(),
  biteship_plan: z.enum(BITESHIP_PLANS).optional(),
});

const pickupView = z.object({
  name: z.string(),
  phone: z.string(),
  address: z.string(),
  postal_code: z.string(),
});
export const shippingSettingsSchema = z.object({
  account: z
    .object({
      mode: z.enum(SHIPPING_MODES),
      couriers: z.array(z.string()),
      pickup: pickupView,
      connected_at: z.string(),
      last_webhook_at: z.string().nullable(),
      cod: z.object({ enabled: z.boolean(), limit: z.number() }),
      /** Why buyers cannot get courier prices now, from the last price check that was refused. */
      problem: z.object({ message: z.string(), since: z.string() }).nullable(),
      /** Biteship accounts only: the plan, this month's bookings and the quota warning. */
      quota: z
        .object({
          plan: z.enum(BITESHIP_PLANS),
          limit: z.number().int().nullable(),
          used: z.number().int(),
          warn: z.boolean(),
          /** Set after Biteship refused a booking for the monthly order quota. */
          problem: z.object({ message: z.string(), since: z.string() }).nullable(),
        })
        .nullable(),
      webhook: z.object({ url: z.string(), header: z.string(), secret: z.string() }),
    })
    .nullable(),
  /** The shop's own address, to start the pickup form with. */
  suggested_pickup: pickupView.nullable(),
  available_couriers: z.array(z.object({ code: z.string(), name: z.string() })),
});

export const serviceChoiceSchema = z.object({
  courier_code: z.string().trim().min(1).max(40),
  service_code: z.string().trim().min(1).max(40),
});
export const linkCourierBodySchema = z.object({ external_id: z.string().trim().min(1).max(80) });
export const courierRateSchema = serviceChoiceSchema.extend({
  courier: z.string(),
  service: z.string(),
  cost: z.number(),
  etd_days: z.string(),
  cod: z.boolean(),
});

const labelPartySchema = z.object({
  name: z.string(),
  phone: z.string(),
  address: z.string(),
  postal_code: z.string(),
});

/**
 * A shipping label: Biteship's own PDF when the shop's plan has the label API, otherwise what
 * the admin prints itself (the waybill as a barcode, sender, receiver, contents, COD).
 */
export const shippingLabelSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("biteship"), url: z.string() }),
  z.object({
    source: z.literal("omza"),
    label: z.object({
      shop_name: z.string(),
      order_number: z.string(),
      tracking_number: z.string(),
      courier: z.string(),
      service: z.string(),
      sender: labelPartySchema,
      receiver: labelPartySchema,
      items: z.array(z.object({ name: z.string(), qty: z.number() })),
      weight_grams: z.number(),
      cod_amount: z.number(),
      note: z.string().nullable(),
    }),
  }),
]);
export type ShippingLabel = z.infer<typeof shippingLabelSchema>;

/** What the seller picks from when booking: the buyer's own choice is `chosen`. */
export const orderRatesSchema = z.object({
  rates: z.array(courierRateSchema),
  chosen: serviceChoiceSchema.nullable(),
  pickup: pickupView,
});

export const tryCourierBodySchema = z.object({
  postal_code: postalCode,
  book: serviceChoiceSchema.optional(),
});
export const tryCourierResultSchema = z.object({
  rates: z.array(courierRateSchema),
  booking: z.object({ tracking_number: z.string().nullable(), status: z.string() }).nullable(),
});

/** The order's latest courier booking, for the seller. */
export const orderCourierSchema = z.object({
  status: z.enum(SHIPMENT_STATUSES),
  courier_code: z.string(),
  service_code: z.string(),
  cost: z.number(),
  tracking_url: z.string().nullable(),
  /** A `BookFailure`, or the courier's own last word (`cancelled`, `disposed`, …). */
  failure: z.string().nullable(),
  mode: z.enum(SHIPPING_MODES),
});
export type OrderCourier = z.infer<typeof orderCourierSchema>;

export type ConnectShippingBody = z.infer<typeof connectShippingBodySchema>;
export type UpdateShippingBody = z.infer<typeof updateShippingBodySchema>;
export type ShippingSettings = z.infer<typeof shippingSettingsSchema>;
export type TryCourierBody = z.infer<typeof tryCourierBodySchema>;
export type TryCourierResult = z.infer<typeof tryCourierResultSchema>;
