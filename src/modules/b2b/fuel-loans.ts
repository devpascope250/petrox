import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Fuel lent and borrowed between us and our suppliers, counted in litres.
 *
 *   they owe us = LEND (approved)                − RECOVERY receipts against it
 *   we owe them = BORROW receipts                − REPAY lines against them (pending or approved)
 *
 * A pending REPAY already counts against what we owe: the litres are promised,
 * and letting a second repayment be raised for the same borrow would pay it
 * back twice. A pending LEND does not count as lent yet — nothing has left —
 * so nothing can be recovered against it until it is approved.
 */

/** What is still out on one LEND line: lent, recovered, and the difference. */
export async function lendOutstanding(db: Db, lineId: string) {
  const line = await db.b2BOrderLine.findUnique({
    where: { id: lineId },
    select: {
      itemId: true, baseQuantity: true,
      order: { select: { orderNo: true, type: true, status: true, supplierId: true } },
      recoveries: { select: { quantityAt20C: true } },
    },
  });
  if (!line) throw new NotFoundError("Lend line");
  if (line.order.type !== "lend") throw new BusinessError("NOT_A_LEND", `${line.order.orderNo} is not a lend`);
  const recovered = line.recoveries.reduce((sum, row) => sum.plus(row.quantityAt20C), new Prisma.Decimal(0));
  return {
    ...line,
    lent: line.baseQuantity.toNumber(),
    recovered: recovered.toNumber(),
    outstanding: line.baseQuantity.minus(recovered).toNumber(),
  };
}

/** What is still owed on one BORROW receipt: borrowed, repaid (or promised), and the difference. */
export async function borrowOutstanding(db: Db, receiptId: string, exceptLineId?: string) {
  const receipt = await db.centralStock.findUnique({
    where: { id: receiptId },
    select: {
      receiptNumber: true, receiptType: true, itemId: true, supplierId: true, quantityAt20C: true,
      repayLines: {
        where: { order: { status: { in: ["pending", "approved"] } }, ...(exceptLineId && { id: { not: exceptLineId } }) },
        select: { baseQuantity: true },
      },
    },
  });
  if (!receipt) throw new NotFoundError("Borrow receipt");
  const name = receipt.receiptNumber ?? "This receipt";
  if (receipt.receiptType !== "borrow") throw new BusinessError("NOT_A_BORROW", `${name} is not a borrow`);
  const repaid = receipt.repayLines.reduce((sum, row) => sum.plus(row.baseQuantity), new Prisma.Decimal(0));
  return {
    ...receipt,
    name,
    borrowed: receipt.quantityAt20C.toNumber(),
    repaid: repaid.toNumber(),
    outstanding: receipt.quantityAt20C.minus(repaid).toNumber(),
  };
}

/** Approved LEND lines with litres still out, for a RECOVERY receipt to name. */
export async function openLends(db: Db, filter: { supplierId?: string; itemId?: string }) {
  const lines = await db.b2BOrderLine.findMany({
    where: {
      ...(filter.itemId && { itemId: filter.itemId }),
      order: { type: "lend", status: "approved", ...(filter.supplierId && { supplierId: filter.supplierId }) },
    },
    orderBy: { createdAt: "asc" },
    select: {
      id: true, baseQuantity: true,
      item: { select: { id: true, name: true } },
      order: { select: { id: true, orderNo: true, decidedAt: true, supplier: { select: { id: true, name: true } } } },
      recoveries: { select: { quantityAt20C: true } },
    },
  });
  return lines
    .map(({ recoveries, baseQuantity, ...line }) => {
      const recovered = recoveries.reduce((sum, row) => sum + Number(row.quantityAt20C), 0);
      return { ...line, lent: Number(baseQuantity), recovered, outstanding: round2(Number(baseQuantity) - recovered) };
    })
    .filter((line) => line.outstanding > 0);
}

/** BORROW receipts with litres still owed, for a REPAY line to name. */
export async function openBorrows(db: Db, filter: { supplierId?: string; itemId?: string }) {
  const receipts = await db.centralStock.findMany({
    where: {
      receiptType: "borrow",
      supplierId: filter.supplierId ?? { not: null },
      ...(filter.itemId && { itemId: filter.itemId }),
    },
    orderBy: { createdAt: "asc" },
    select: {
      id: true, receiptNumber: true, offloadingDate: true, createdAt: true, quantityAt20C: true,
      item: { select: { id: true, name: true, baseUnitId: true } },
      supplier: { select: { id: true, name: true } },
      deport: { select: { id: true, name: true } },
      repayLines: { where: { order: { status: { in: ["pending", "approved"] } } }, select: { baseQuantity: true } },
    },
  });
  return receipts
    .map(({ repayLines, quantityAt20C, ...receipt }) => {
      const repaid = repayLines.reduce((sum, row) => sum + Number(row.baseQuantity), 0);
      return { ...receipt, borrowed: Number(quantityAt20C), repaid, outstanding: round2(Number(quantityAt20C) - repaid) };
    })
    .filter((receipt) => receipt.outstanding > 0);
}

/**
 * The position with each supplier, per product: both directions side by side,
 * never netted — a litre we owe one depot is not a litre they owe us.
 */
export async function loanBalances(db: Db, filter: { supplierId?: string }) {
  const [lends, borrows] = await Promise.all([
    db.b2BOrderLine.findMany({
      where: { order: { type: "lend", status: "approved", ...(filter.supplierId && { supplierId: filter.supplierId }) } },
      select: {
        baseQuantity: true, item: { select: { id: true, name: true } },
        order: { select: { supplier: { select: { id: true, name: true } } } },
        recoveries: { select: { quantityAt20C: true } },
      },
    }),
    db.centralStock.findMany({
      where: { receiptType: "borrow", supplierId: filter.supplierId ?? { not: null } },
      select: {
        quantityAt20C: true, item: { select: { id: true, name: true } }, supplier: { select: { id: true, name: true } },
        repayLines: { where: { order: { status: "approved" } }, select: { baseQuantity: true } },
      },
    }),
  ]);
  type Row = {
    supplier: { id: string; name: string }; item: { id: string; name: string };
    lent: number; recovered: number; borrowed: number; repaid: number;
  };
  const rows = new Map<string, Row>();
  const row = (supplier: Row["supplier"], item: Row["item"]) => {
    const key = `${supplier.id}:${item.id}`;
    if (!rows.has(key)) rows.set(key, { supplier, item, lent: 0, recovered: 0, borrowed: 0, repaid: 0 });
    return rows.get(key)!;
  };
  for (const line of lends) {
    if (!line.order.supplier) continue;
    const r = row(line.order.supplier, line.item);
    r.lent += Number(line.baseQuantity);
    r.recovered += line.recoveries.reduce((sum, x) => sum + Number(x.quantityAt20C), 0);
  }
  for (const receipt of borrows) {
    if (!receipt.supplier) continue;
    const r = row(receipt.supplier, receipt.item);
    r.borrowed += Number(receipt.quantityAt20C);
    // Only what has actually left: a pending repayment is promised, not paid.
    r.repaid += receipt.repayLines.reduce((sum, x) => sum + Number(x.baseQuantity), 0);
  }
  return [...rows.values()]
    .map((r) => ({
      ...r,
      lent: round2(r.lent), recovered: round2(r.recovered), borrowed: round2(r.borrowed), repaid: round2(r.repaid),
      theyOweUs: round2(r.lent - r.recovered),
      weOweThem: round2(r.borrowed - r.repaid),
    }))
    .sort((a, b) => a.supplier.name.localeCompare(b.supplier.name) || a.item.name.localeCompare(b.item.name));
}

const round2 = (value: number) => Math.round(value * 100) / 100;
