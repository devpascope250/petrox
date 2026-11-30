import { z } from "zod";
import { uuidSchema } from "../../shared/validation/primitives.js";

const flag = z.union([z.boolean(), z.enum(["true", "false"])]).optional()
  .transform((value) => value === true || value === "true");

/**
 * Who signs what, and at which level. A role is an authorizer once per type.
 *
 * `B2B_ORDER` says which B2B orders the role signs — TRANSFER, RE-EXPORT, or
 * both — and must sign at least one, or it would sit on the ladder signing
 * nothing. A `LOADING_ORDER` authorizer has no such choice.
 */
export const authorizerSchema = z.object({
  type: z.enum(["LOADING_ORDER", "B2B_ORDER"]).default("LOADING_ORDER"),
  levels: z.coerce.number().int().positive().default(1),
  roleId: uuidSchema,
  forTransfer: flag,
  forReExport: flag,
}).refine(
  (input) => input.type !== "B2B_ORDER" || input.forTransfer || input.forReExport,
  { message: "Choose whether this role signs Transfer, Re-Export or both", path: ["forTransfer"] },
).transform((input) => input.type === "B2B_ORDER" ? input : { ...input, forTransfer: false, forReExport: false });

export type AuthorizerSchema = z.infer<typeof authorizerSchema>;
