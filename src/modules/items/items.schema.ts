import { z } from "zod";
import { nonEmptyNameSchema, paginationQuerySchema, uuidSchema } from "../../shared/validation/index.js";

export const createItemSchema = z.object({
    name: nonEmptyNameSchema,
    descriptions: z.string().optional().nullable(),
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
