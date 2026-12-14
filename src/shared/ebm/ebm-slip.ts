import { z } from "zod";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { AppError } from "../../utils/errors.js";

type Db = PrismaClient | Prisma.TransactionClient;

const COMBINED = /^combined[\s.:]*/i;

/**
 * An EBM (tax) receipt number as it is kept: `SDC010193766/16113`. One receipt
 * printed for two sales is written `Combined SDC010192402/1040` on the second,
 * as the old system's users did.
 */
export function tidyEbm(value: string) {
  const text = value.trim().replace(/\s+/g, " ");
  const combined = COMBINED.test(text);
  const number = text.replace(COMBINED, "").replace(/\s+/g, "").replace(/\.+$/, "").toUpperCase();
  return number ? `${combined ? "Combined " : ""}${number}` : "";
}

export const ebmSlipSchema = z.string().max(80, "That is too long for an EBM number").transform(tidyEbm)
  .refine((v) => /^(Combined )?[A-Z0-9][A-Z0-9/-]{2,45}$/.test(v), "Enter the EBM number as printed, like SDC010193766/16113");

/** `{ ebmSlipNo }`: the number, or empty to take a wrong one off. */
export const ebmBodySchema = z.object({
  ebmSlipNo: z.preprocess((v) => (typeof v === "string" && !v.trim() ? null : v), ebmSlipSchema.nullable()),
}).strict();

/**
 * One receipt belongs to one sale, wherever that sale was recorded. The second
 * sale of a shared receipt says so (`Combined …`) and is not held to it.
 */
export async function assertEbmFree(db: Db, ebmSlipNo: string | null | undefined, self: { pos?: string; fuel?: string; bay?: string } = {}) {
  if (!ebmSlipNo || COMBINED.test(ebmSlipNo)) return;
  const [pos, fuel, bay] = await Promise.all([
    db.generalTransaction.findFirst({ where: { ebmSlipNo, ...(self.pos ? { id: { not: self.pos } } : {}) }, select: { transactionCode: true } }),
    db.fuelSale.findFirst({ where: { ebmSlipNo, ...(self.fuel ? { id: { not: self.fuel } } : {}) }, select: { createdAt: true } }),
    db.lubBaySale.findFirst({ where: { ebmSlipNo, status: { not: "cancelled" }, ...(self.bay ? { id: { not: self.bay } } : {}) }, select: { saleNo: true } }),
  ]);
  const used = pos?.transactionCode ?? bay?.saleNo ?? (fuel ? `a fuel sale of ${fuel.createdAt.toISOString().slice(0, 10)}` : null);
  if (used) {
    throw new AppError(409, "EBM_NUMBER_USED", `EBM ${ebmSlipNo} is already on ${used}. If one receipt covers both sales, write "Combined ${ebmSlipNo}"`);
  }
}
