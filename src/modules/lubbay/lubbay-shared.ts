import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, ConflictError, NotFoundError, forbidden } from "../../utils/errors.js";
import { pathOf } from "../items/items-catalogue.js";
import { assertSignsStep, signsStep, stepApprovers } from "../approvals/approvals.js";
import { notify } from "../notices/notices.js";
import type { ApprovalTypeName } from "./lubbay.schema.js";

export type Db = PrismaClient | Prisma.TransactionClient;
export const D = (value: Prisma.Decimal | number | string) => new Prisma.Decimal(value);
export const day = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);

export const userName = { select: { id: true, firstName: true, lastName: true } } as const;
export const itemRef = {
  select: { id: true, name: true, baseUnit: { select: { id: true, code: true, name: true } },
    itemClass: { select: { name: true, itemClass: { select: { name: true } } } } },
} as const;
export const unitRef = { select: { id: true, factorialValue: true, unit: { select: { id: true, code: true, name: true } } } } as const;

type ItemPayload = Prisma.ItemGetPayload<typeof itemRef>;
/** An item as the pages show it: its name, its place and its base unit. */
export const presentItem = ({ itemClass, ...item }: ItemPayload) => ({
  ...item, path: pathOf({ name: item.name, itemClass }),
});

/** Whether this user may approve this kind of document (LubBay kinds are approved in one step). */
export async function isApprover(db: Db, userId: string, type: ApprovalTypeName) {
  return signsStep(db, userId, type, 1);
}

export async function assertApprover(db: Db, userId: string, type: ApprovalTypeName) {
  await assertSignsStep(db, userId, type, 1);
}

/**
 * Rings the bell of the people who approve this kind of document (LubBay
 * kinds have one step), inside the transaction that made it wait.
 */
export async function tellApprovers(db: Db, type: ApprovalTypeName, notice: { title: string; description: string; link: string; createdBy: string }) {
  const approvers = await stepApprovers(db, type, 1);
  return notify(db, { ...notice, type, userIds: approvers.map((a) => a.id) });
}

/** Whether this person works at the site: their home site, or one they are assigned to. */
export async function assignedTo(db: Db, actor: { userId: string; siteId?: string | null }, siteId: string) {
  if (actor.siteId === siteId) return true;
  return Boolean(await db.userSites.findFirst({ where: { userId: actor.userId, siteId, status: "active" }, select: { id: true } }));
}

/**
 * One bottle (can, piece) of a pack, in the item's base measure: a pack's
 * code says how many it holds — 3X4L (12 L) holds 3, so a bottle is 4 L;
 * 16X500ML (8000 ML) → 500 ML. A unit with no count is one bottle.
 */
export function bottleOf(unit: { factorialValue: number; unit: { code: string } }) {
  const count = Number(/^\s*(\d+)\s*X/i.exec(unit.unit.code)?.[1] ?? 1) || 1;
  return (unit.factorialValue || 1) / count;
}

/**
 * The packs a sale draws on, in order, for `need` in the base measure. The
 * line's own pack first; then the packs whose bottle the amount is a whole
 * number of, largest bottle first (4 L → the 3X4L can before 12X1L); then the
 * rest, smallest bottle first. Each gives what it holds, a fraction of a pack
 * included: 2.8 L with 2.3 L on 12X1L is 2.3 from 12X1L and 0.5 from 3X4L.
 * The base unit holds nothing, so it is never drawn on unless it is the item's
 * own (an item sold only per litre or per piece).
 */
export function salePackOrder<U extends { id: string; factorialValue: number; unit: { code: string } }>(own: string, need: number, units: U[]) {
  const fits = (unit: U) => {
    const ratio = need / bottleOf(unit);
    return Math.abs(ratio - Math.round(ratio)) < 1e-9 && Math.round(ratio) > 0;
  };
  const others = units.filter((unit) => unit.id !== own);
  const whole = others.filter(fits).sort((a, b) => bottleOf(b) - bottleOf(a));
  const rest = others.filter((unit) => !fits(unit)).sort((a, b) => bottleOf(a) - bottleOf(b));
  return [...units.filter((unit) => unit.id === own), ...whole, ...rest];
}

export function minOf(a: Prisma.Decimal, b: Prisma.Decimal) {
  return a.lessThan(b) ? a : b;
}

/** Soonest expiry first; undated last; then the oldest. */
export function fefo<T extends { expirationDate: Date | null; createdAt: Date }>(rows: T[]) {
  return rows.sort((a, b) =>
    (a.expirationDate?.getTime() ?? Infinity) - (b.expirationDate?.getTime() ?? Infinity)
    || a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * Typed lines checked. Stock is kept in the unit typed — a carton stays a
 * carton — so `baseQuantity` is only written down for reference. The item must be one
 * that is sold — not a Class, nothing under it — and the unit one of its own,
 * still in use. The factor is copied: a carton changed later must not change
 * what this document said it held.
 */
export async function resolveLines<T extends { itemId: string; itemUnitId: string; quantity: number }>(db: Db, lines: T[]) {
  const units = await db.itemUnit.findMany({
    where: { id: { in: [...new Set(lines.map((line) => line.itemUnitId))] } },
    select: {
      id: true, itemId: true, status: true, factorialValue: true, unit: { select: { code: true } },
      item: { select: { name: true, status: true, parentId: true, baseUnit: { select: { code: true } }, _count: { select: { items: true } } } },
    },
  });
  return lines.map((line, index) => {
    const unit = units.find((row) => row.id === line.itemUnitId);
    if (!unit || unit.itemId !== line.itemId) {
      throw new BusinessError("LUBBAY_UNIT_MISMATCH", `Line ${index + 1}: that unit does not belong to the item`);
    }
    if (!unit.item.parentId || unit.item._count.items > 0) {
      throw new BusinessError("LUBBAY_ITEM_NOT_TRADED", `Line ${index + 1}: ${unit.item.name} groups other items — choose the one that is stocked`);
    }
    if (unit.status !== "active" || unit.item.status !== "active") {
      throw new BusinessError("LUBBAY_INACTIVE", `Line ${index + 1}: ${unit.item.name} per ${unit.unit.code} is switched off`);
    }
    // Since 2026-12-23 quantities and prices are recorded as typed (litres, pieces, kg); the pack (12X1L) is only a label: no factor.
    const quantity = D(line.quantity).toDecimalPlaces(2);
    return {
      ...line, quantity, factor: 1, baseQuantity: quantity,
      name: unit.item.name, unitCode: unit.unit.code, baseCode: unit.item.baseUnit?.code ?? "L",
    };
  });
}

