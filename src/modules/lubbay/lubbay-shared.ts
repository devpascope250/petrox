import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, ConflictError, NotFoundError, forbidden } from "../../utils/errors.js";
import { pathOf } from "../items/items-catalogue.js";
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

/** Whether this user may approve this kind of document. */
export async function isApprover(db: Db, userId: string, type: ApprovalTypeName) {
  return Boolean(await db.moduleApprover.findFirst({ where: { userId, type, status: "active" }, select: { id: true } }));
}

const APPROVES: Record<ApprovalTypeName, string> = {
  LUBBAY_RECEIPT: "Orders (P.Os and opening stock)",
  LUBBAY_TRANSFER: "Transfer Items",
  LUBBAY_COUNT: "Stock Evaluation",
  LUBBAY_SALE: "Bay sales",
};

export async function assertApprover(db: Db, userId: string, type: ApprovalTypeName) {
  if (!(await isApprover(db, userId, type))) {
    throw forbidden(`You are not an approver for ${APPROVES[type]}. Ask to be added on the Approvers page.`);
  }
}

/** Whether this person works at the site: their home site, or one they are assigned to. */
export async function assignedTo(db: Db, actor: { userId: string; siteId?: string | null }, siteId: string) {
  if (actor.siteId === siteId) return true;
  return Boolean(await db.userSites.findFirst({ where: { userId: actor.userId, siteId, status: "active" }, select: { id: true } }));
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
      item: { select: { name: true, status: true, parentId: true, _count: { select: { items: true } } } },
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
    const quantity = D(line.quantity);
    return {
      ...line, quantity, factor: unit.factorialValue, baseQuantity: quantity.mul(unit.factorialValue),
      name: unit.item.name, unitCode: unit.unit.code,
    };
  });
}

export class ModuleApprovers {
  constructor(private db: PrismaClient) {}

  async list(type?: ApprovalTypeName) {
    const rows = await this.db.moduleApprover.findMany({
      where: type ? { type } : {},
      orderBy: [{ type: "asc" }, { createdAt: "asc" }],
      select: {
        id: true, type: true, status: true, createdAt: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
        creator: userName,
      },
    });
    return rows;
  }

  /** The kinds of document this user may approve — for the pages to show their buttons. */
  async mine(userId: string) {
    const rows = await this.db.moduleApprover.findMany({ where: { userId, status: "active" }, select: { type: true } });
    return rows.map((row) => row.type);
  }

  async add(userId: string, type: ApprovalTypeName, createdBy: string) {
    const user = await this.db.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } });
    if (!user) throw new NotFoundError("User");
    const existing = await this.db.moduleApprover.findUnique({ where: { userId_type: { userId, type } } });
    if (existing?.status === "active") {
      throw new ConflictError("APPROVER_EXISTS", `${user.firstName} ${user.lastName} already approves these`);
    }
    // Switched back on rather than added twice: the row keeps its history.
    return existing
      ? this.db.moduleApprover.update({ where: { id: existing.id }, data: { status: "active", createdBy } })
      : this.db.moduleApprover.create({ data: { userId, type, createdBy } });
  }

  async toggle(id: string) {
    const row = await this.db.moduleApprover.findUnique({ where: { id } });
    if (!row) throw new NotFoundError("Approver");
    return this.db.moduleApprover.update({
      where: { id }, data: { status: row.status === "active" ? "inactive" : "active" },
    });
  }
}
