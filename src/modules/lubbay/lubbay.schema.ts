import { z } from "zod";
import { ebmSlipSchema } from "../../shared/ebm/ebm-slip.js";
import {
  pagedDatesQuerySchema as sharedPagedDates,
  paginationQuerySchema as sharedPagination,
  uuidSchema,
} from "../../shared/validation/index.js";

/**
 * LubBay Main Stock lists show every row, never pages: the page asks for all
 * of them at once (LUBBAY_ALL_ROWS in the app), within the date window it
 * opens on. So the cap here is far above the app-wide 100.
 */
export const LUBBAY_MAX_ROWS = 5000;
const allRows = { pageSize: z.coerce.number().int().min(1).max(LUBBAY_MAX_ROWS).default(20) };
const paginationQuerySchema = sharedPagination.extend(allRows);
const pagedDatesQuerySchema = sharedPagedDates.extend(allRows);

/** A calendar day, `2027-06-30`, stored at UTC midnight. */
const daySchema = z.iso.date("Use a date like 2027-06-30").transform((day) => new Date(`${day}T00:00:00.000Z`));
const optionalDay = z.preprocess((v) => (v === "" ? null : v), daySchema.nullable().optional());
const text = (max: number) => z.preprocess(
  (v) => (typeof v === "string" ? v.trim() || null : v),
  z.string().max(max).nullable().optional(),
);
const quantitySchema = z.coerce.number("Enter a quantity").positive("Must be more than zero").max(1e12);

export const approvalTypes = ["LUBBAY_RECEIPT", "LUBBAY_TRANSFER", "LUBBAY_COUNT", "LUBBAY_SALE", "LUBBAY_B2B", "LUBBAY_REQUISITION"] as const;

/** The U.P is never typed: it is copied from Order Pricing. */
export const receiptLineSchema = z.object({
  itemId: uuidSchema,
  itemUnitId: uuidSchema,
  quantity: quantitySchema,
  /** Opening stock only: a P.O's expiry and lot are given when it is delivered. */
  expirationDate: optionalDay,
  lotNumber: text(64),
});

export const receiptBodySchema = z.object({
  type: z.enum(["opening", "supplier"]),
  supplierId: uuidSchema.nullable().optional(),
  reference: text(100),
  /** Opening stock only: a P.O is dated when it is delivered. */
  receivedDate: z.preprocess((v) => (v === "" ? null : v), daySchema.nullable().optional()),
  note: text(2000),
  lines: z.array(receiptLineSchema).min(1, "Add at least one item").max(200),
}).refine((body) => body.type !== "supplier" || body.supplierId, {
  message: "Choose the supplier", path: ["supplierId"],
}).refine((body) => body.type !== "opening" || body.receivedDate, {
  message: "Give the day it was counted", path: ["receivedDate"],
});

/** A P.O arriving at central: the day, the delivery note, and per line what is printed on the pack. */
export const deliverBodySchema = z.object({
  receivedDate: daySchema,
  reference: text(100),
  lines: z.array(z.object({ lineId: uuidSchema, expirationDate: optionalDay, lotNumber: text(64) })).max(200).default([]),
});

export const orderPriceBodySchema = z.object({
  itemUnitId: uuidSchema,
  price: z.coerce.number("Enter a price").positive("Must be more than zero").max(1e12),
  /** U/S.Price: the unit selling price. Left out, the one in force is kept. */
  sellingPrice: z.coerce.number("Enter a price").positive("Must be more than zero").max(1e12).nullish(),
});

export const orderPriceListQuerySchema = paginationQuerySchema.extend({
  classId: uuidSchema.optional(),
  itemId: uuidSchema.optional(),
  priced: z.enum(["yes", "no"]).optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});

export const sitePriceBodySchema = z.object({
  siteId: uuidSchema,
  itemUnitId: uuidSchema,
  price: z.coerce.number("Enter a price").positive("Must be more than zero").max(1e12),
  /** This site's own P.Price; empty, the site buys at the shared Order Pricing price. */
  purchasePrice: z.coerce.number("Enter a price").positive("Must be more than zero").max(1e12).nullish(),
});

export const sitePriceRefSchema = z.object({ siteId: uuidSchema, itemUnitId: uuidSchema });

export const sitePriceListQuerySchema = orderPriceListQuerySchema.extend({ siteId: uuidSchema });

export const transferBodySchema = z.object({
  siteId: uuidSchema,
  note: text(2000),
  /** From an approved requisition: its approved quantities are what is sent, whatever lines say. */
  requisitionId: uuidSchema.nullable().optional(),
  lines: z.array(z.object({ itemId: uuidSchema, itemUnitId: uuidSchema, quantity: quantitySchema })).max(200).default([]),
}).refine((body) => body.requisitionId || body.lines.length > 0, { message: "Add at least one item", path: ["lines"] });

export const receiveBodySchema = z.object({
  /** What arrived per line, in the unit the line was sent in. */
  lines: z.array(z.object({ lineId: uuidSchema, receivedQuantity: z.coerce.number().min(0).max(1e12) })).min(1),
});

export const cancelBodySchema = z.object({ reason: z.string().trim().min(3, "Say why").max(2000) });

export const listQuerySchema = pagedDatesQuerySchema.extend({
  status: z.string().trim().optional(),
  siteId: uuidSchema.optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});


const money = z.coerce.number("Enter an amount").positive("Must be more than zero").max(1e13);
const search = z.string().trim().max(100).optional().transform((v) => v || undefined);

/** Pay PO: one payment against one P.O. */
export const paymentBodySchema = z.object({
  receiptId: uuidSchema,
  amount: money,
  paidOn: daySchema,
  accountId: z.string().trim().min(1, "Choose the account"),
  reference: text(100),
  note: text(2000),
});

export const paymentListQuerySchema = pagedDatesQuerySchema.extend({
  status: z.enum(["active", "cancelled"]).optional(),
  accountId: z.string().trim().optional(),
  supplierId: uuidSchema.optional(),
  receiptId: uuidSchema.optional(),
  search,
});

export const payableQuerySchema = pagedDatesQuerySchema.extend({ search });

/** Stock Evaluation: counted lines at central (no siteId) or one site. */
export const countBodySchema = z.object({
  siteId: uuidSchema.nullable().optional(),
  countDate: daySchema,
  note: text(2000),
  lines: z.array(z.object({
    itemUnitId: uuidSchema,
    physical: z.coerce.number("Enter what was counted").min(0).max(1e12),
    ebm: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.coerce.number().min(0).max(1e12).nullable()),
    comment: text(500),
  })).min(1, "Count at least one product").max(2000),
});

export const countListQuerySchema = pagedDatesQuerySchema.extend({
  /** A site's id, or `central`. */
  siteId: z.string().trim().optional(),
  status: z.enum(["draft", "approved", "cancelled"]).optional(),
  search,
});

/** The sheet a count is typed on: at a place, narrowed to a Class (and an Item under it) like Stock status. */
export const countSheetQuerySchema = z.object({
  siteId: uuidSchema.optional(),
  classId: uuidSchema.optional(),
  itemId: uuidSchema.optional(),
});

/** A bay sale: products and services, paid by accounts, the rest on the client's credit. */
export const saleBodySchema = z.object({
  siteId: uuidSchema,
  saleDate: daySchema,
  clientId: uuidSchema.nullable().optional(),
  customerName: text(120),
  plate: text(30),
  discount: z.coerce.number().min(0).max(1e13).default(0),
  discountNote: text(200),
  note: text(2000),
  /** The EBM (tax) receipt number; may also be written later (PATCH /sales/:id/ebm). */
  ebmSlipNo: z.preprocess((v) => (typeof v === "string" && !v.trim() ? null : v), ebmSlipSchema.nullable().optional()),
  lines: z.array(z.object({
    itemId: uuidSchema,
    itemUnitId: uuidSchema,
    /** May be a fraction of a pack — half a 500ML bottle. */
    quantity: z.coerce.number("Enter a quantity").positive("Must be more than zero").max(1e9),
  })).min(1, "Add at least one product or service").max(200),
  payments: z.array(z.object({
    accountId: z.string().trim().min(1, "Choose the account"),
    amount: money,
    reference: text(100),
  })).max(10).default([]),
});

export const saleListQuerySchema = pagedDatesQuerySchema.extend({
  siteId: uuidSchema.optional(),
  status: z.enum(["draft", "approved", "cancelled"]).optional(),
  clientId: uuidSchema.optional(),
  search,
});

/** Reports over a period; the dates are required, so a report never reads the whole table. */
const periodSchema = z.object({ startDate: z.coerce.date(), endDate: z.coerce.date() });

export const transferReportQuerySchema = periodSchema.extend({
  type: z.enum(["sent", "received"]).default("sent"),
  siteId: uuidSchema.optional(),
});

export const periodReportQuerySchema = periodSchema.extend({
  siteId: uuidSchema.optional(),
  supplierId: uuidSchema.optional(),
  clientId: uuidSchema.optional(),
});

/** General Item(s) Sales: a period, a site, and who sold (optional). */
export const itemSalesReportQuerySchema = periodSchema.extend({
  siteId: uuidSchema.optional(),
  sellerId: uuidSchema.optional(),
});

export const yearReportQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  siteId: uuidSchema.optional(),
});

export const dayReportQuerySchema = z.object({ date: daySchema, siteId: uuidSchema.optional() });

/** Monthly Sales Report by Day: whole days, one column each. */
export const dailySalesReportQuerySchema = z.object({
  startDate: daySchema, endDate: daySchema, siteId: uuidSchema.optional(), classId: uuidSchema.optional(),
}).refine((q) => q.endDate >= q.startDate, { path: ["endDate"], message: "The last day comes after the first" })
  .refine((q) => (q.endDate.getTime() - q.startDate.getTime()) / 86_400_000 < 62, { path: ["endDate"], message: "Choose at most 62 days: each day is a column" });
export const loansReportQuerySchema = z.object({ startDate: daySchema, endDate: daySchema, siteId: uuidSchema.optional() });

/** Stock status for a period: central, or one site; filtered like the Items page. */
export const stockStatusQuerySchema = pagedDatesQuerySchema.extend({
  siteId: uuidSchema.optional(),
  classId: uuidSchema.optional(),
  itemId: uuidSchema.optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});

export type StockStatusQuery = z.infer<typeof stockStatusQuerySchema>;
export type ReceiptBody = z.infer<typeof receiptBodySchema>;
export type DeliverBody = z.infer<typeof deliverBodySchema>;
export type OrderPriceListQuery = z.infer<typeof orderPriceListQuerySchema>;
export type SitePriceListQuery = z.infer<typeof sitePriceListQuerySchema>;
export type TransferBody = z.infer<typeof transferBodySchema>;
export type ReceiveBody = z.infer<typeof receiveBodySchema>;
/** A site returning a received transfer: some or all of its lines, in the packs they came in. */
export const returnBodySchema = z.object({
  transferId: uuidSchema,
  reason: z.string().trim().min(3, "Say why it goes back").max(2000),
  lines: z.array(z.object({ transferLineId: uuidSchema, quantity: quantitySchema, reason: text(1000) }))
    .min(1, "Return at least one item").max(200),
});

/** Central saying what of a return arrived, per line, in packs. */
export const returnReceiveBodySchema = receiveBodySchema;

// ─── LubBay B2B ──────────────────────────────────────────────────────────────

export const b2bClientBodySchema = z.object({
  name: z.string().trim().min(2, "Give the company name").max(191),
  tinNumber: z.string().trim().min(3, "Give the TIN").max(50),
  location: z.string().trim().min(2, "Give the location").max(191),
  address: text(191),
  phone: text(30),
  email: z.preprocess((v) => (typeof v === "string" ? v.trim() || null : v), z.email("Not an email address").max(191).nullable().optional()),
});

export const b2bClientListQuerySchema = paginationQuerySchema.extend({
  search,
  status: z.enum(["active", "inactive"]).optional(),
});

/** Priced per pack; the total is worked out, never typed. */
export const b2bQuotationBodySchema = z.object({
  clientId: uuidSchema,
  dateDone: daySchema,
  currencyCode: text(10),
  note: text(2000),
  lines: z.array(z.object({
    itemId: uuidSchema, itemUnitId: uuidSchema, quantity: quantitySchema,
    unitPrice: z.coerce.number("Enter a price").positive("Must be more than zero").max(1e12),
  })).min(1, "Add at least one item").max(200),
});

export const b2bQuotationStatusSchema = z.object({
  status: z.enum(["sent", "rejected", "cancelled"]),
  comment: text(1000),
}).refine((body) => body.status === "sent" || body.comment, { message: "Say why", path: ["comment"] });

const blankToUndefined = (v: unknown) => (v === "" ? undefined : v);
/** One payment, from a form carrying its proof as a file. Paid in full before anything goes: no credit. */
export const b2bPaymentBodySchema = z.object({
  modeId: uuidSchema,
  amount: money,
  paidOn: daySchema,
  reference: z.preprocess(blankToUndefined, z.string().trim().max(120).optional()),
  note: z.preprocess(blankToUndefined, z.string().trim().max(1000).optional()),
});

export const b2bOrderBodySchema = z.object({
  quotationId: uuidSchema,
  deliveredTo: text(191),
  vehiclePlate: text(30),
  note: text(2000),
});

export const b2bListQuerySchema = listQuerySchema.extend({ clientId: uuidSchema.optional() });

export const b2bReportQuerySchema = periodSchema.extend({
  clientId: uuidSchema.optional(),
  search,
});

/** A site asking central for packs central holds. */
export const requisitionBodySchema = z.object({
  siteId: uuidSchema,
  reason: text(2000),
  lines: z.array(z.object({ itemId: uuidSchema, itemUnitId: uuidSchema, quantity: quantitySchema }))
    .min(1, "Ask for at least one item").max(200),
});

/** The approver's decision per line, in packs; a changed quantity says why. 0 drops a line. */
export const requisitionApproveSchema = z.object({
  comment: text(1000),
  lines: z.array(z.object({
    lineId: uuidSchema,
    approvedQuantity: z.coerce.number("Enter a quantity").min(0).max(1e12),
    changeReason: text(1000),
  })).min(1),
});

export type RequisitionBody = z.infer<typeof requisitionBodySchema>;
export type RequisitionApprove = z.infer<typeof requisitionApproveSchema>;
export type ReturnBody = z.infer<typeof returnBodySchema>;
export type B2BClientBody = z.infer<typeof b2bClientBodySchema>;
export type B2BClientListQuery = z.infer<typeof b2bClientListQuerySchema>;
export type B2BQuotationBody = z.infer<typeof b2bQuotationBodySchema>;
export type B2BQuotationStatus = z.infer<typeof b2bQuotationStatusSchema>;
export type B2BPaymentBody = z.infer<typeof b2bPaymentBodySchema>;
export type B2BOrderBody = z.infer<typeof b2bOrderBodySchema>;
export type B2BReportQuery = z.infer<typeof b2bReportQuerySchema>;
export type ListQuery = z.infer<typeof listQuerySchema>;
export type PaymentBody = z.infer<typeof paymentBodySchema>;
export type PaymentListQuery = z.infer<typeof paymentListQuerySchema>;
export type PayableQuery = z.infer<typeof payableQuerySchema>;
export type CountBody = z.infer<typeof countBodySchema>;
export type CountListQuery = z.infer<typeof countListQuerySchema>;
export type CountSheetQuery = z.infer<typeof countSheetQuerySchema>;
export type SaleBody = z.infer<typeof saleBodySchema>;
export type SaleListQuery = z.infer<typeof saleListQuerySchema>;
export type TransferReportQuery = z.infer<typeof transferReportQuerySchema>;
export type PeriodReportQuery = z.infer<typeof periodReportQuerySchema>;
export type ItemSalesReportQuery = z.infer<typeof itemSalesReportQuerySchema>;
export type YearReportQuery = z.infer<typeof yearReportQuerySchema>;
export type DayReportQuery = z.infer<typeof dayReportQuerySchema>;
export type ApprovalTypeName = (typeof approvalTypes)[number];
