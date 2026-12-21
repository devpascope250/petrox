import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { assertApprover, D, day, tellApprovers, itemRef, presentItem, resolveLines, unitRef, userName, type Db } from "./lubbay-shared.js";
import { notify, usersWithPermission } from "../notices/notices.js";
import { orderPricesOf } from "./lubbay-order-prices.js";
import type { DeliverBody, ListQuery, ReceiptBody } from "./lubbay.schema.js";

const link = (id: string) => `/lubbay/orders?open=${id}`;

const receiptSelect = {
  id: true, receiptNo: true, type: true, reference: true, receivedDate: true, note: true, status: true,
  approvedAt: true, deliveredAt: true, createdAt: true,
  supplier: { select: { id: true, name: true } },
  creator: userName,
  payments: {
    orderBy: { paidOn: "asc" },
    select: {
      id: true, amount: true, paidOn: true, reference: true, status: true, cancelReason: true,
      account: { select: { id: true, name: true, type: true } }, creator: userName,
    },
  },
  approver: userName,
  deliverer: userName,
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true, quantity: true, factor: true, baseQuantity: true, unitPrice: true, unitCost: true,
      expirationDate: true, lotNumber: true,
      item: itemRef, itemUnit: unitRef, batch: { select: { id: true, onHand: true } },
    },
  },
} satisfies Prisma.LubBayReceiptSelect;

function present({ lines, receivedDate, payments, ...row }: Prisma.LubBayReceiptGetPayload<{ select: typeof receiptSelect }>) {
  const presented = lines.map(({ item, quantity, baseQuantity, unitPrice, unitCost, expirationDate, batch, ...line }) => ({
    ...line,
    item: presentItem(item),
    quantity: Number(quantity),
    baseQuantity: Number(baseQuantity),
    /** U.P, per unit ordered. */
    unitPrice: unitPrice === null ? null : Number(unitPrice),
    /** T.P: quantity × U.P. */
    totalPrice: unitPrice === null ? null : Number(quantity.mul(unitPrice).toFixed(2)),
    unitCost: unitCost === null ? null : Number(unitCost),
    expirationDate: day(expirationDate),
    batch: batch ? { id: batch.id, onHand: Number(batch.onHand) } : null,
  }));
  const totalPrice = Math.round(presented.reduce((sum, line) => sum + (line.totalPrice ?? 0), 0) * 100) / 100;
  const paid = Math.round(payments.filter((p) => p.status === "active").reduce((sum, p) => sum + Number(p.amount), 0) * 100) / 100;
  return {
    ...row,
    receivedDate: day(receivedDate),
    lines: presented,
    /** The order's total, over the lines that carry a price. */
    totalPrice,
    /** Pay PO: what is paid to the supplier so far, and what is still owed. */
    paid,
    balance: Math.round((totalPrice - paid) * 100) / 100,
    payState: row.type !== "supplier" ? null : paid <= 0 ? "unpaid" : paid >= totalPrice ? "paid" : "part",
    payments: payments.map(({ amount, paidOn, ...p }) => ({ ...p, amount: Number(amount), paidOn: day(paidOn) })),
  };
}

/**
 * One batch per line and its ledger row: the goods are now in central stock,
 * on the pack they came in, counted in the base measure — 10 cartons of 12X1L
 * are 120 L on 12X1L, never loose litres. The cost is per base unit (U.P ÷ factor).
 */
async function putInStock(tx: Db, receiptId: string, userId: string) {
  const lines = await tx.lubBayReceiptLine.findMany({ where: { receiptId }, include: { receipt: { select: { receiptNo: true } } } });
  for (const line of lines) {
    const batch = await tx.lubBayBatch.create({
      data: {
        itemId: line.itemId, itemUnitId: line.itemUnitId, receiptLineId: line.id, expirationDate: line.expirationDate,
        unitCost: line.unitCost === null ? null : line.unitCost.div(line.factor).toDecimalPlaces(4),
        received: line.baseQuantity, onHand: line.baseQuantity,
        reference: line.receipt.receiptNo, lotNumber: line.lotNumber,
      },
    });
    await tx.lubBayStockMove.create({
      data: { level: "central", itemId: line.itemId, batchId: batch.id, kind: "receipt", quantity: line.baseQuantity, receiptId, createdBy: userId },
    });
  }
}

/**
 * Orders: what comes into central. A supplier order (a P.O) is written with
 * the Order Pricing price of each unit, approved, and then waits — "Awaiting
 * P.Os" — until it is delivered; only delivery puts it in stock, with the
 * expiry and lot read off the packs. Opening stock is counted, not ordered:
 * approving it puts it straight in stock. A delivered order never changes —
 * its goods may already be at a site.
 */
export class LubBayReceipts {
  constructor(private db: PrismaClient) {}

  async list(query: ListQuery) {
    const where: Prisma.LubBayReceiptWhereInput = {
      createdAt: { gte: query.startDate, lte: query.endDate },
      ...(query.status ? { status: query.status as never } : {}),
      ...(query.search ? {
        OR: [
          { receiptNo: { contains: query.search } },
          { reference: { contains: query.search } },
          { supplier: { name: { contains: query.search } } },
          { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBayReceipt.findMany({ ...paginationArgs(query), where, select: receiptSelect, orderBy: sortedBy("LubBayReceipt", query, [{ createdAt: "desc" }])}),
      this.db.lubBayReceipt.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  async find(id: string) {
    const row = await this.db.lubBayReceipt.findUnique({ where: { id }, select: receiptSelect });
    if (!row) throw new NotFoundError("Order");
    return present(row);
  }

  /**
   * Lines checked, with their U.P copied from Order Pricing. A P.O line must
   * have a price; opening stock takes one when there is one, so it is valued.
   */
  private async checked(body: ReceiptBody) {
    if (body.type === "supplier") {
      const supplier = await this.db.supplier.findUnique({ where: { id: body.supplierId! }, select: { id: true } });
      if (!supplier) throw new NotFoundError("Supplier");
    }
    const lines = await resolveLines(this.db, body.lines);
    const prices = await orderPricesOf(this.db, lines.map((line) => line.itemUnitId));
    return lines.map((line, index) => {
      const unitPrice = prices.get(line.itemUnitId) ?? null;
      if (body.type === "supplier" && unitPrice === null) {
        throw new BusinessError("LUBBAY_NO_ORDER_PRICE", `Line ${index + 1}: ${line.name} has no Order Pricing for that unit — set it first`);
      }
      const opening = body.type === "opening";
      return {
        itemId: line.itemId, itemUnitId: line.itemUnitId, quantity: line.quantity, factor: line.factor,
        baseQuantity: line.baseQuantity,
        unitPrice,
        // Per pack, as priced; the batch keeps it per base unit.
        unitCost: unitPrice,
        expirationDate: opening ? line.expirationDate ?? null : null,
        lotNumber: opening ? line.lotNumber ?? null : null,
      };
    });
  }

  private header(body: ReceiptBody) {
    const opening = body.type === "opening";
    return {
      supplierId: opening ? null : body.supplierId!,
      reference: body.reference ?? null,
      receivedDate: opening ? body.receivedDate! : null,
      note: body.note ?? null,
    };
  }

  async create(body: ReceiptBody, userId: string) {
    const lines = await this.checked(body);
    const id = await this.db.$transaction(async (tx) => {
      const receiptNo = await nextDocumentNumber(tx, body.type === "supplier"
        ? { name: "lubbay-po", period: currentPeriod(), prefix: "PO" }
        : { name: "lubbay-opening", period: currentPeriod(), prefix: "OS" });
      const receipt = await tx.lubBayReceipt.create({
        data: { receiptNo, type: body.type, ...this.header(body), createdBy: userId, lines: { create: lines } },
        select: { id: true },
      });
      await tellApprovers(tx, "LUBBAY_RECEIPT", {
        title: `${receiptNo} waits for approval`,
        description: `${body.type === "supplier" ? "A P.O" : "Opening stock"} of ${lines.length} line${lines.length === 1 ? "" : "s"} to approve.`,
        link: link(receipt.id), createdBy: userId,
      });
      return receipt.id;
    });
    return this.find(id);
  }

  async update(id: string, body: ReceiptBody) {
    const current = await this.find(id);
    if (current.status !== "draft") throw new BusinessError("LUBBAY_RECEIPT_LOCKED", `${current.receiptNo} is ${current.status} and can no longer change`);
    // The number says which it is (PO… or OS…), so it cannot turn into the other.
    if (current.type !== body.type) throw new BusinessError("LUBBAY_RECEIPT_TYPE_FIXED", `${current.receiptNo} stays ${current.type === "supplier" ? "a P.O" : "opening stock"} — cancel it and write a new one`);
    const lines = await this.checked(body);
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayReceipt.updateMany({ where: { id, status: "draft" }, data: this.header(body) });
      if (!claimed.count) throw new BusinessError("LUBBAY_RECEIPT_LOCKED", `${current.receiptNo} can no longer change`);
      await tx.lubBayReceiptLine.deleteMany({ where: { receiptId: id } });
      await tx.lubBayReceiptLine.createMany({ data: lines.map((line) => ({ ...line, receiptId: id })) });
    });
    return this.find(id);
  }

  /** A P.O goes to "Awaiting P.Os"; opening stock goes straight into stock. */
  async approve(id: string, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_RECEIPT");
    await this.db.$transaction(async (tx) => {
      const receipt = await tx.lubBayReceipt.findUnique({ where: { id }, select: { type: true, receiptNo: true, createdBy: true } });
      if (!receipt) throw new NotFoundError("Order");
      const now = new Date();
      const opening = receipt.type === "opening";
      // Claimed by the update itself, so two approvers at once cannot both act.
      const claimed = await tx.lubBayReceipt.updateMany({
        where: { id, status: "draft" },
        data: opening
          ? { status: "delivered", approvedBy: userId, approvedAt: now, deliveredBy: userId, deliveredAt: now }
          : { status: "approved", approvedBy: userId, approvedAt: now },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_RECEIPT_NOT_DRAFT", "Only a draft can be approved");
      if (opening) await putInStock(tx, id, userId);
      await notify(tx, {
        type: "LUBBAY_RECEIPT", title: `${receipt.receiptNo} approved`,
        description: opening ? "The opening stock is in stock." : "The P.O awaits delivery: say what arrived when it comes.",
        link: link(id), createdBy: userId,
        // Who wrote it, and for a P.O who takes deliveries.
        userIds: [receipt.createdBy, ...(opening ? [] : await usersWithPermission(tx, ["lubbay.receipts.receive", "lubbay.receipts.manage"]))],
      });
    });
    return this.find(id);
  }

  /** An awaiting P.O has arrived: dated, its packs' expiry and lot noted, and put in stock. */
  async deliver(id: string, body: DeliverBody, userId: string) {
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayReceipt.updateMany({
        where: { id, status: "approved", type: "supplier" },
        data: {
          status: "delivered", deliveredBy: userId, deliveredAt: new Date(), receivedDate: body.receivedDate,
          ...(body.reference ? { reference: body.reference } : {}),
        },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_RECEIPT_NOT_AWAITING", "Only an approved P.O awaiting delivery can be delivered");
      const lineIds = new Set((await tx.lubBayReceiptLine.findMany({ where: { receiptId: id }, select: { id: true } })).map((line) => line.id));
      for (const line of body.lines) {
        if (!lineIds.has(line.lineId)) throw new BusinessError("LUBBAY_LINE_NOT_ON_ORDER", "A line given is not on this P.O");
        await tx.lubBayReceiptLine.update({
          where: { id: line.lineId },
          data: { expirationDate: line.expirationDate ?? null, lotNumber: line.lotNumber ?? null },
        });
      }
      await putInStock(tx, id, userId);
    });
    return this.find(id);
  }

  /**
   * A draft is cancelled by whoever may edit; a P.O already approved and
   * awaiting delivery only by an approver. Nothing is in stock either way.
   */
  async cancel(id: string, userId: string) {
    const current = await this.find(id);
    if (current.paid > 0) {
      throw new BusinessError("LUBBAY_RECEIPT_PAID", `${current.receiptNo} has payments on it — cancel them on Pay PO first`);
    }
    if (current.status === "approved") await assertApprover(this.db, userId, "LUBBAY_RECEIPT");
    else if (current.status !== "draft") {
      throw new BusinessError("LUBBAY_RECEIPT_NOT_CANCELLABLE", `${current.receiptNo} is ${current.status} and can no longer be cancelled`);
    }
    const claimed = await this.db.lubBayReceipt.updateMany({ where: { id, status: current.status }, data: { status: "cancelled" } });
    if (!claimed.count) throw new BusinessError("LUBBAY_RECEIPT_NOT_CANCELLABLE", `${current.receiptNo} changed meanwhile — reload it`);
    return this.find(id);
  }
}
