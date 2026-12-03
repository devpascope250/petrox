import { z } from "zod";
import { uuidSchema } from "../../shared/validation/index.js";

/** How many of the item's base unit one of this unit equals; 1 for the base unit itself. */
const factorSchema = z.coerce.number("Must be a whole number").int("Must be a whole number").positive("Must be at least 1");

/**
 * What is printed on the pack, scanned or typed. A scanner types the code like
 * a keyboard, so stray spaces are trimmed; blank means none.
 */
export const barcodeSchema = z.preprocess(
  (v) => (typeof v === "string" ? v.trim() || null : v),
  z.string()
    .max(64, "A barcode is at most 64 characters")
    .regex(/^[\x21-\x7E]+$/, "A barcode is letters, digits and symbols, with no spaces")
    .nullable(),
);

export const createItemUnitSchema = z.object({
  itemId: uuidSchema,
  unitId: uuidSchema,
  factorialValue: factorSchema,
  barcode: barcodeSchema.optional(),
});

export const updateItemUnitSchema = z.object({
  itemId: uuidSchema.optional(),
  unitId: uuidSchema.optional(),
  factorialValue: factorSchema.optional(),
  // null clears it; left out keeps it.
  barcode: barcodeSchema.optional(),
}).refine((data) => Object.keys(data).length > 0, "At least one field is required");

export const barcodeParamsSchema = z.object({ barcode: z.string().trim().min(1).max(64) });

export type CreateItemUnit = z.infer<typeof createItemUnitSchema>;
export type UpdateItemUnit = z.infer<typeof updateItemUnitSchema>;
