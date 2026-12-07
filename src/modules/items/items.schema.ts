import { z } from "zod";
import { nonEmptyNameSchema, paginationQuerySchema, uuidSchema } from "../../shared/validation/index.js";

/** The company's own code; blank means none. */
export const itemCodeSchema = z.preprocess(
  (v) => (typeof v === "string" ? v.trim() || null : v),
  z.string().max(64, "An item code is at most 64 characters").nullable(),
);

/** A calendar day, `2027-06-30`; blank means none. */
export const expirationDateSchema = z.preprocess(
  (v) => (v === "" ? null : v),
  z.iso.date("Use a date like 2027-06-30").transform((day) => new Date(`${day}T00:00:00.000Z`)).nullable(),
);

export const createItemSchema = z.object({
    name: nonEmptyNameSchema,
    descriptions: z.string().optional().nullable(),
    // Both optional: left out keeps what is there, null clears it.
    itemCode: itemCodeSchema.optional(),
    expirationDate: expirationDateSchema.optional(),
    /** Labour sold at the bay (wheel alignment, tyre fitting): charged, never stocked. Left out keeps what is there. */
    isService: z.boolean().optional(),
    parentId: z.uuid().optional().nullable(),
    baseUnitId: z.uuid().optional().nullable(),
    units: z.array(
      z.object({
        unitId: uuidSchema,
        factorialValue: z.int().positive()
      })
    ).max(250).optional()
  });

export const createUnitSchema = z.object({
    name: nonEmptyNameSchema,
    code: nonEmptyNameSchema
});

export type CreateUnitSchema = z.infer<typeof createUnitSchema>;


export type CreateItemSchema = z.infer<typeof createItemSchema>;
/** The Items page's table: the ends of the branches under a Class or an Item. */
export const itemCatalogueQuerySchema = paginationQuerySchema.extend({
  classId: uuidSchema.optional(),
  itemId: uuidSchema.optional(),
  search: z.string().trim().max(100).optional().transform((value) => value || undefined),
  status: z.enum(["active", "inactive"]).optional(),
});

export type ItemCatalogueQuery = z.infer<typeof itemCatalogueQuerySchema>;
