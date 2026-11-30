import { z } from "zod";
import {
  nonEmptyNameSchema,
  pagedDatesQuerySchema,
  paginationQuerySchema,
  phoneSchema,
  uuidSchema,
} from "../../shared/validation/index.js";

const dateRange = <T extends { startDate?: Date; endDate?: Date }>({ startDate, endDate }: T) =>
  !startDate || !endDate || startDate <= endDate;
const dateRangeError = { message: "startDate must be before or equal to endDate", path: ["endDate"] };

/* ------------------------------------------------------------------------ */
/* B2B clients                                                               */
/* ------------------------------------------------------------------------ */

export const b2bClientSchema = z.object({
  name: nonEmptyNameSchema,
  tinNumber: z.string().trim().min(1, "TIN is required").max(50),
  location: z.string().trim().min(1, "Location is required").max(191),
  address: z.string().trim().max(191).optional(),
  phone: phoneSchema.optional(),
});

export const b2bClientListQuerySchema = paginationQuerySchema.extend({
  /** Matched against the name, TIN, location and phone. */
  search: z.string().trim().max(80).optional(),
  status: z.enum(["active", "inactive"]).optional(),
});

/* ------------------------------------------------------------------------ */
/* Quotations                                                                */
/* ------------------------------------------------------------------------ */

const quotationLineSchema = z.object({
  itemId: uuidSchema,
  unitId: uuidSchema,
  quantity: z.coerce.number().positive("Quantity must be more than nothing"),
  /** Optional: a quotation may name quantities before a price is agreed. */
  unitPrice: z.coerce.number().nonnegative().optional(),
});

export const quotationSchema = z.object({
  clientId: uuidSchema,
  dateDone: z.coerce.date(),
  /** One currency for the whole quotation, by its code (e.g. `USD`). */
  currencyCode: z.string().trim().toUpperCase().min(1).max(10).optional(),
  note: z.string().trim().max(1000).optional(),
  lines: z.array(quotationLineSchema)
    .min(1, "A quotation needs at least one product")
    .max(20)
    .refine((lines) => new Set(lines.map((line) => line.itemId)).size === lines.length,
      "Each product may appear only once"),
}).refine(
  // A price in no currency cannot be read: 1,200 of what?
  ({ currencyCode, lines }) => !lines.some((line) => line.unitPrice !== undefined) || !!currencyCode,
  { message: "Name the currency the prices are in", path: ["currencyCode"] },
);

/** The moves a quotation makes by hand. Accepting is done by making the order. */
export const quotationStatusSchema = z.object({
  status: z.enum(["sent", "rejected", "cancelled"]),
  comment: z.string().trim().max(1000).optional(),
});

export const quotationListQuerySchema = pagedDatesQuerySchema.extend({
  /** Matched against the number, the client and the note. */
  search: z.string().trim().max(80).optional(),
  status: z.enum(["draft", "sent", "accepted", "rejected", "cancelled"]).optional(),
  clientId: uuidSchema.optional(),
}).refine(dateRange, dateRangeError);

/* ------------------------------------------------------------------------ */
/* B2B orders                                                                */
/* ------------------------------------------------------------------------ */

const plateSchema = z.string().trim().toUpperCase().min(1).max(20);

/**
 * An order made from a quotation the client took.
 *
 * RE-EXPORT must say which truck carries it and where it is going, because the
 * client's truck is nobody's rig on record here. TRANSFER changes owner in the
 * depot and has no truck, so it is refused one rather than storing a plate
 * nobody will check.
 */
export const createB2BOrderSchema = z.object({
  quotationId: uuidSchema,
  type: z.enum(["transfer", "reExport"]),
  truckPlate: plateSchema.optional(),
  trailerPlate: plateSchema.optional(),
  destinationCountry: z.string().trim().min(1).max(80).optional(),
  customsDocumentNo: z.string().trim().min(1).max(80).optional(),
  note: z.string().trim().max(1000).optional(),
}).superRefine((order, ctx) => {
  const reExportOnly = ["truckPlate", "trailerPlate", "destinationCountry", "customsDocumentNo"] as const;
  for (const field of reExportOnly) {
    if (order.type === "reExport" && !order[field]) {
      ctx.addIssue({ code: "custom", path: [field], message: "Required for a re-export" });
    }
    if (order.type === "transfer" && order[field]) {
      ctx.addIssue({ code: "custom", path: [field], message: "Only a re-export carries this" });
    }
  }
});

/** Refusing or cancelling: both say why. */
export const b2bOrderReasonSchema = z.object({
  comment: z.string().trim().min(1, "Say why").max(1000),
});

export const b2bOrderListQuerySchema = pagedDatesQuerySchema.extend({
  /** Matched against the number, the client, the truck and the customs document. */
  search: z.string().trim().max(80).optional(),
  type: z.enum(["transfer", "reExport"]).optional(),
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  clientId: uuidSchema.optional(),
}).refine(dateRange, dateRangeError);

export type B2BClientInput = z.infer<typeof b2bClientSchema>;
export type B2BClientListQuery = z.infer<typeof b2bClientListQuerySchema>;
export type QuotationInput = z.infer<typeof quotationSchema>;
export type QuotationStatusInput = z.infer<typeof quotationStatusSchema>;
export type QuotationListQuery = z.infer<typeof quotationListQuerySchema>;
export type CreateB2BOrderInput = z.infer<typeof createB2BOrderSchema>;
export type B2BOrderListQuery = z.infer<typeof b2bOrderListQuerySchema>;
