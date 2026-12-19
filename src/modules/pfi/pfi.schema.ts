import { z } from "zod";
import { backdateSchema } from "../../shared/dates/backdate.js";
import {
  recordIdSchema,
  nonEmptyNameSchema,
  uuidSchema,
} from "../../shared/validation/index.js";

/**
 * A PFI invoices a shipment, so it belongs to the **cargo** — not to the
 * nomination that later loads from it. Cargo ids are cuids.
 */
export const createPfiSchema = z.object({
  cargoId: recordIdSchema,
  currencyId: uuidSchema,
  currancyCode: nonEmptyNameSchema,
  amount: z.coerce.number(),
  pfiReference: nonEmptyNameSchema,
  unitPrice: z.coerce.number(),
  supportingDocUrl: z.string().optional(),
  createdBy: z.string().optional(),
  /** The day it belongs to, when keyed in late. Creating only. */
  createdAt: backdateSchema,
});

export const createCurrancySchema = z.object({
  code: nonEmptyNameSchema,
  name: nonEmptyNameSchema,
  rate: z.coerce.number(),
});

export type CreateCurrancySchema = z.infer<typeof createCurrancySchema>;
export type CreatePfiSchema = z.infer<typeof createPfiSchema>;
