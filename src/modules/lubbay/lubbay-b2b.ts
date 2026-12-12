import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, ConflictError, NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { assertApprover, D, day, itemRef, presentItem, resolveLines, unitRef, userName, type Db } from "./lubbay-shared.js";
import type {
  B2BClientBody, B2BClientListQuery, B2BOrderBody, B2BPaymentBody, B2BQuotationBody, B2BQuotationStatus, B2BReportQuery, ListQuery,
} from "./lubbay.schema.js";

/**
 * LubBay B2B — lubricants sold to other companies from central stock, the PSS
 * B2B flow with its own clients (rule of 2026-12-10):
 *
 *   quotation  draft → sent; priced per pack, the total worked out
 *   payments   money received with its proof, until it covers the total exactly.
 *              Paid before anything goes: there is no credit.
 *   confirm    someone confirms the payments cover it → paymentConfirmed
 *   order      made from it (lines and prices copied) → the quotation is accepted
 *   approve    a LUBBAY_B2B approver takes the goods off central, soonest expiry
 *              first, per pack in the base measure. Final.
 *   refuse / cancel  a pending order only; the quotation goes back to
 *              paymentConfirmed so another order can be made from it.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;
/** A quotation still taking payments and changes. */
const OPEN = ["draft", "sent"] as const;

// ─── Clients ────────────────────────────────────────────────────────────────

const clientSelect = {
  id: true, name: true, tinNumber: true, location: true, address: true, phone: true, email: true, status: true, createdAt: true,
} satisfies Prisma.LubBayB2BClientSelect;

export class LubBayB2BClients {
  constructor(private db: PrismaClient) {}

  async list(query: B2BClientListQuery) {
    const where: Prisma.LubBayB2BClientWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.search ? {
        OR: [{ name: { contains: query.search } }, { tinNumber: { contains: query.search } }, { location: { contains: query.search } }, { phone: { contains: query.search } }],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBayB2BClient.findMany({ ...paginationArgs(query), where, select: clientSelect, orderBy: sortedBy("LubBayB2BClient", query, [{ name: "asc" }])}),
      this.db.lubBayB2BClient.count({ where }),
    ]);
    return paginatedData(rows, total, query);
  }

  private async unique(body: B2BClientBody, id?: string) {
    const taken = await this.db.lubBayB2BClient.findFirst({ where: { tinNumber: body.tinNumber, ...(id ? { id: { not: id } } : {}) }, select: { name: true } });
    if (taken) throw new ConflictError(`TIN ${body.tinNumber} is already ${taken.name}`);
  }

  async create(body: B2BClientBody) {
    await this.unique(body);
    return this.db.lubBayB2BClient.create({ data: body, select: clientSelect });
  }

  async update(id: string, body: B2BClientBody) {
    if (!(await this.db.lubBayB2BClient.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundError("B2B client");
    await this.unique(body, id);
    return this.db.lubBayB2BClient.update({ where: { id }, data: body, select: clientSelect });
  }

  /** Switched off, never deleted: quotations and orders name it. */
  async toggle(id: string) {
    const row = await this.db.lubBayB2BClient.findUnique({ where: { id }, select: { status: true } });
    if (!row) throw new NotFoundError("B2B client");
    return this.db.lubBayB2BClient.update({ where: { id }, data: { status: row.status === "active" ? "inactive" : "active" }, select: clientSelect });
  }
}

// ─── Quotations and payments ────────────────────────────────────────────────

const paymentSelect = {
  id: true, status: true, modeName: true, amount: true, currencyCode: true, paidOn: true, reference: true, proofUrl: true,
  note: true, createdAt: true, cancelledAt: true, cancelReason: true, recorder: userName, canceller: userName,
} satisfies Prisma.LubBayB2BPaymentSelect;

const lineSelect = {
  id: true, quantity: true, factor: true, baseQuantity: true, unitPrice: true, totalPrice: true, item: itemRef, itemUnit: unitRef,
} as const;

const quotationSelect = {
  id: true, quotationNo: true, dateDone: true, currencyCode: true, status: true, note: true, createdAt: true, paymentConfirmedAt: true,
  client: { select: clientSelect }, creator: userName, paymentConfirmer: userName,
  lines: { orderBy: { id: "asc" }, select: lineSelect },
  payments: { orderBy: { createdAt: "asc" }, select: paymentSelect },
  orders: { orderBy: { createdAt: "asc" }, select: { id: true, orderNo: true, status: true, createdAt: true } },
} satisfies Prisma.LubBayB2BQuotationSelect;

type LinePayload = Prisma.LubBayB2BQuotationLineGetPayload<{ select: typeof lineSelect }>;
const presentLine = ({ item, quantity, baseQuantity, unitPrice, totalPrice, ...line }: LinePayload) => ({
  ...line, item: presentItem(item), quantity: Number(quantity), baseQuantity: Number(baseQuantity),
  unitPrice: Number(unitPrice), totalPrice: Number(totalPrice),
});

type PaymentPayload = Prisma.LubBayB2BPaymentGetPayload<{ select: typeof paymentSelect }>;
const presentPayment = ({ amount, paidOn, ...row }: PaymentPayload) => ({ ...row, amount: Number(amount), paidOn: day(paidOn) });

/** total = the lines; paid = payments not withdrawn; remaining = what is still to be paid. */
function summaryOf(row: { lines: Array<{ totalPrice: Prisma.Decimal }>; payments: Array<{ status: string; amount: Prisma.Decimal }> }) {
  const total = round2(row.lines.reduce((sum, line) => sum + Number(line.totalPrice), 0));
  const paid = round2(row.payments.filter((p) => p.status === "recorded").reduce((sum, p) => sum + Number(p.amount), 0));
  return { total, paid, remaining: round2(total - paid) };
}

function presentQuotation({ lines, payments, dateDone, ...row }: Prisma.LubBayB2BQuotationGetPayload<{ select: typeof quotationSelect }>) {
  return {
    ...row, dateDone: day(dateDone), summary: summaryOf({ lines, payments }),
    lines: lines.map(presentLine), payments: payments.map(presentPayment),
  };
}

/** Per pack in the base measure: what central holds on each. */
async function centralHeld(db: Db, itemUnitIds: string[]) {
  const rows = await db.lubBayBatch.groupBy({ by: ["itemUnitId"], where: { itemUnitId: { in: itemUnitIds }, onHand: { gt: 0 } }, _sum: { onHand: true } });
  return new Map(rows.map((row) => [row.itemUnitId, D(row._sum.onHand ?? 0)]));
}

export class LubBayB2BQuotations {
  constructor(private db: PrismaClient) {}

  /**
   * The form's lists: active clients, payment modes, currencies, and every bay
   * product with what central holds per pack and the company Item Price, which
   * a line starts from.
   */
  async options() {
    const [clients, modes, currencies, items, held, prices] = await Promise.all([
      this.db.lubBayB2BClient.findMany({ where: { status: "active" }, select: { id: true, name: true, tinNumber: true }, orderBy: { name: "asc" } }),
      this.db.paymentMode.findMany({ where: { status: "active" }, select: { id: true, name: true, requiresReference: true }, orderBy: { name: "asc" } }),
      this.db.currency.findMany({ select: { code: true, name: true }, orderBy: { code: "asc" } }),
      this.db.item.findMany({
        where: { status: "active", parentId: { not: null }, items: { none: {} }, cuves: { none: {} } },
        select: {
          ...itemRef.select,
          itemUnits: { where: { status: "active" }, orderBy: { factorialValue: "asc" }, select: { id: true, factorialValue: true, unit: { select: { id: true, code: true, name: true } } } },
        },
        orderBy: { name: "asc" },
      }),
      this.db.lubBayBatch.groupBy({ by: ["itemUnitId"], where: { onHand: { gt: 0 } }, _sum: { onHand: true } }),
      this.db.itemPrice.findMany({ where: { status: "active" }, orderBy: { createdAt: "asc" }, select: { itemUnitId: true, price: true } }),
    ]);
    const onHand = new Map(held.map((row) => [row.itemUnitId, Number(row._sum.onHand ?? 0)]));
    const price = new Map(prices.map((row) => [row.itemUnitId, Number(row.price)]));
    return {
      clients, modes, currencies,
      items: items
        .map(({ itemUnits, ...item }) => ({
          ...presentItem(item),
          // The base unit holds nothing once an item has packs (rule of 2026-12-10), so it cannot be sold B2B.
          units: itemUnits.filter((unit) => itemUnits.length === 1 || unit.unit.id !== item.baseUnit?.id).map((unit) => ({
            ...unit, price: price.get(unit.id) ?? null,
            // In packs, as a line is typed; and in the base measure, as it is held.
            centralOnHand: round2((onHand.get(unit.id) ?? 0) / (unit.factorialValue || 1)),
            centralOnHandBase: onHand.get(unit.id) ?? 0,
          })),
        }))
        .filter((item) => item.units.length > 0),
    };
  }

  async list(query: ListQuery & { clientId?: string }) {
    const where: Prisma.LubBayB2BQuotationWhereInput = {
      createdAt: { gte: query.startDate, lte: query.endDate },
      ...(query.status ? { status: query.status as never } : {}),
      ...(query.clientId ? { clientId: query.clientId } : {}),
      ...(query.search ? {
        OR: [
          { quotationNo: { contains: query.search } },
          { client: { name: { contains: query.search } } },
          { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBayB2BQuotation.findMany({ ...paginationArgs(query), where, select: quotationSelect, orderBy: sortedBy("LubBayB2BQuotation", query, [{ createdAt: "desc" }])}),
      this.db.lubBayB2BQuotation.count({ where }),
    ]);
    return paginatedData(rows.map(presentQuotation), total, query);
  }

  async find(id: string, db: Db = this.db) {
    const row = await db.lubBayB2BQuotation.findUnique({ where: { id }, select: quotationSelect });
    if (!row) throw new NotFoundError("Quotation");
    return presentQuotation(row);
  }

  private async prepare(db: Db, body: B2BQuotationBody) {
    const client = await db.lubBayB2BClient.findUnique({ where: { id: body.clientId }, select: { status: true, name: true } });
    if (!client) throw new NotFoundError("B2B client");
    if (client.status !== "active") throw new BusinessError("LUBBAY_B2B_CLIENT_INACTIVE", `${client.name} is switched off`);
    if (body.currencyCode && !(await db.currency.findFirst({ where: { code: body.currencyCode }, select: { id: true } }))) {
      throw new BusinessError("CURRENCY_UNKNOWN", `"${body.currencyCode}" is not a currency on record`);
    }
    const lines = await resolveLines(db, body.lines);
    return lines.map((line) => ({
      itemId: line.itemId, itemUnitId: line.itemUnitId, quantity: line.quantity, factor: line.factor, baseQuantity: line.baseQuantity,
      unitPrice: D(line.unitPrice), totalPrice: line.quantity.mul(line.unitPrice).toDecimalPlaces(2),
    }));
  }

  async create(body: B2BQuotationBody, userId: string) {
    const id = await this.db.$transaction(async (tx) => {
      const lines = await this.prepare(tx, body);
      const quotationNo = await nextDocumentNumber(tx, { name: "lubbay-b2b-quotation", period: currentPeriod(), prefix: "LBQ" });
      const row = await tx.lubBayB2BQuotation.create({
        data: {
          quotationNo, clientId: body.clientId, dateDone: body.dateDone, currencyCode: body.currencyCode ?? null, note: body.note ?? null,
          createdBy: userId, lines: { create: lines },
        },
        select: { id: true },
      });
      return row.id;
    });
    return this.find(id);
  }

  async update(id: string, body: B2BQuotationBody) {
    await this.db.$transaction(async (tx) => {
      const current = await this.find(id, tx);
      if (!OPEN.includes(current.status as (typeof OPEN)[number])) {
        throw new BusinessError("LUBBAY_B2B_QUOTATION_CLOSED", `A ${current.status} quotation can no longer be changed`);
      }
      if (current.payments.some((p) => p.status === "recorded")) {
        throw new BusinessError("LUBBAY_B2B_HAS_PAYMENTS", "Payments are recorded against this quotation; withdraw them before changing it");
      }
      const lines = await this.prepare(tx, body);
      await tx.lubBayB2BQuotationLine.deleteMany({ where: { quotationId: id } });
      await tx.lubBayB2BQuotation.update({
        where: { id },
        data: { clientId: body.clientId, dateDone: body.dateDone, currencyCode: body.currencyCode ?? null, note: body.note ?? null, lines: { create: lines } },
      });
    }, { isolationLevel: "Serializable" });
    return this.find(id);
  }

  /** draft → sent; draft or sent → rejected or cancelled, with a reason, once no payment stands on it. */
  async changeStatus(id: string, body: B2BQuotationStatus) {
    await this.db.$transaction(async (tx) => {
      const current = await this.find(id, tx);
      const allowed = body.status === "sent" ? ["draft"] : ["draft", "sent"];
      if (!allowed.includes(current.status)) {
        throw new BusinessError("LUBBAY_B2B_QUOTATION_MOVE", `A ${current.status} quotation cannot be marked ${body.status}`);
      }
      if (body.status !== "sent" && current.payments.some((p) => p.status === "recorded")) {
        throw new BusinessError("LUBBAY_B2B_HAS_PAYMENTS", "Payments are recorded against this quotation; withdraw them first");
      }
      const note = body.comment ? [current.note, `${body.status}: ${body.comment}`].filter(Boolean).join("\n") : current.note;
      await tx.lubBayB2BQuotation.update({ where: { id }, data: { status: body.status, note } });
    }, { isolationLevel: "Serializable" });
    return this.find(id);
  }

  /** Money received, with its proof; held to what is still to be paid. */
  async pay(id: string, body: B2BPaymentBody, proofUrl: string | null, userId: string) {
    await this.db.$transaction(async (tx) => {
      const current = await this.find(id, tx);
      if (!OPEN.includes(current.status as (typeof OPEN)[number])) {
        throw new BusinessError("LUBBAY_B2B_QUOTATION_CLOSED", `A ${current.status} quotation takes no more payments`);
      }
      if (body.amount > current.summary.remaining) {
        throw new BusinessError("LUBBAY_B2B_PAYMENT_TOO_MUCH",
          `${current.summary.remaining.toLocaleString()} ${current.currencyCode ?? ""} is still to be paid on ${current.quotationNo}; ${body.amount.toLocaleString()} was entered`.replace("  ", " "));
      }
      const mode = await tx.paymentMode.findUnique({ where: { id: body.modeId }, select: { id: true, name: true, status: true, requiresReference: true } });
      if (!mode) throw new NotFoundError("Payment mode");
      if (mode.status !== "active") throw new BusinessError("MODE_INACTIVE", `${mode.name} is no longer offered`);
      if (mode.requiresReference && !body.reference) throw new BusinessError("REFERENCE_REQUIRED", `A ${mode.name} payment needs its reference`);
      if (!proofUrl) throw new BusinessError("PROOF_REQUIRED", "Attach the proof of payment");
      await tx.lubBayB2BPayment.create({
        data: {
          quotationId: id, modeId: mode.id, modeName: mode.name, amount: D(body.amount), currencyCode: current.currencyCode,
          paidOn: body.paidOn, reference: body.reference ?? null, proofUrl, note: body.note ?? null, createdBy: userId,
        },
      });
    }, { isolationLevel: "Serializable" });
    return this.find(id);
  }

  /** Withdraws a payment entered by mistake, while the quotation is still open. Kept, never deleted. */
  async cancelPayment(paymentId: string, reason: string, userId: string) {
    const row = await this.db.lubBayB2BPayment.findUnique({ where: { id: paymentId }, select: { status: true, quotationId: true, quotation: { select: { status: true } } } });
    if (!row) throw new NotFoundError("Payment");
    if (row.status !== "recorded") throw new BusinessError("LUBBAY_B2B_PAYMENT_CLOSED", "This payment is already withdrawn");
    if (!OPEN.includes(row.quotation.status as (typeof OPEN)[number])) {
      throw new BusinessError("LUBBAY_B2B_PAYMENT_LOCKED", "The payment was confirmed; it can no longer be withdrawn");
    }
    await this.db.lubBayB2BPayment.updateMany({
      where: { id: paymentId, status: "recorded" },
      data: { status: "cancelled", cancelledBy: userId, cancelledAt: new Date(), cancelReason: reason },
    });
    return this.find(row.quotationId);
  }

  /** Confirms the payments cover the total exactly, so the order may be made. */
  async confirmPayment(id: string, userId: string) {
    await this.db.$transaction(async (tx) => {
      const current = await this.find(id, tx);
      if (!OPEN.includes(current.status as (typeof OPEN)[number])) {
        throw new BusinessError("LUBBAY_B2B_QUOTATION_CLOSED", `A ${current.status} quotation cannot be confirmed`);
      }
      if (current.summary.remaining !== 0) {
        throw new BusinessError("LUBBAY_B2B_NOT_PAID", `${current.summary.remaining.toLocaleString()} is still to be paid on ${current.quotationNo}`);
      }
      await tx.lubBayB2BQuotation.update({ where: { id }, data: { status: "paymentConfirmed", paymentConfirmedBy: userId, paymentConfirmedAt: new Date() } });
    }, { isolationLevel: "Serializable" });
    return this.find(id);
  }
}

// ─── Orders ─────────────────────────────────────────────────────────────────

const orderSelect = {
  id: true, orderNo: true, currencyCode: true, status: true, deliveredTo: true, vehiclePlate: true, note: true, createdAt: true,
  decidedAt: true, decisionComment: true,
  quotation: { select: { id: true, quotationNo: true, dateDone: true } },
  client: { select: clientSelect }, creator: userName, decider: userName,
  lines: {
    orderBy: { id: "asc" },
    select: {
      ...lineSelect,
      picks: { orderBy: { id: "asc" }, select: { id: true, quantity: true, batch: { select: { id: true, expirationDate: true, lotNumber: true, reference: true } } } },
    },
  },
} satisfies Prisma.LubBayB2BOrderSelect;

function presentOrder({ lines, quotation, ...row }: Prisma.LubBayB2BOrderGetPayload<{ select: typeof orderSelect }>) {
  return {
    ...row,
    quotation: { ...quotation, dateDone: day(quotation.dateDone) },
    total: round2(lines.reduce((sum, line) => sum + Number(line.totalPrice), 0)),
    lines: lines.map(({ picks, ...line }) => ({
      ...presentLine(line),
      picks: picks.map(({ batch, quantity, ...pick }) => ({
        ...pick, quantity: Number(quantity),
        batch: { id: batch.id, expirationDate: day(batch.expirationDate), lotNumber: batch.lotNumber, receiptNo: batch.reference },
      })),
    })),
  };
}

export class LubBayB2BOrders {
  constructor(private db: PrismaClient) {}

  async list(query: ListQuery & { clientId?: string }) {
    const where: Prisma.LubBayB2BOrderWhereInput = {
      createdAt: { gte: query.startDate, lte: query.endDate },
      ...(query.status ? { status: query.status as never } : {}),
      ...(query.clientId ? { clientId: query.clientId } : {}),
      ...(query.search ? {
        OR: [
          { orderNo: { contains: query.search } },
          { quotation: { quotationNo: { contains: query.search } } },
          { client: { name: { contains: query.search } } },
          { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBayB2BOrder.findMany({ ...paginationArgs(query), where, select: orderSelect, orderBy: sortedBy("LubBayB2BOrder", query, [{ createdAt: "desc" }])}),
      this.db.lubBayB2BOrder.count({ where }),
    ]);
    return paginatedData(rows.map(presentOrder), total, query);
  }

  async find(id: string) {
    const row = await this.db.lubBayB2BOrder.findUnique({ where: { id }, select: orderSelect });
    if (!row) throw new NotFoundError("B2B order");
    return presentOrder(row);
  }

  /** Central must hold every pack the lines name, per pack in the base measure. */
  private async assertStock(db: Db, lines: Array<{ itemUnitId: string; baseQuantity: Prisma.Decimal; factor: number; name: string; unitCode: string }>) {
    const wanted = new Map<string, Prisma.Decimal>();
    for (const line of lines) wanted.set(line.itemUnitId, (wanted.get(line.itemUnitId) ?? D(0)).add(line.baseQuantity));
    const held = await centralHeld(db, [...wanted.keys()]);
    for (const [itemUnitId, want] of wanted) {
      const have = held.get(itemUnitId) ?? D(0);
      if (have.lessThan(want)) {
        const line = lines.find((row) => row.itemUnitId === itemUnitId)!;
        throw new BusinessError("LUBBAY_SHORT",
          `Central holds ${have.div(line.factor).toDecimalPlaces(2).toString()} ${line.unitCode} of ${line.name}, not ${want.div(line.factor).toDecimalPlaces(2).toString()}`);
      }
    }
  }

  /** From a quotation whose payment was confirmed: its lines and prices copied. */
  async create(body: B2BOrderBody, userId: string) {
    const id = await this.db.$transaction(async (tx) => {
      const quotation = await tx.lubBayB2BQuotation.findUnique({
        where: { id: body.quotationId },
        select: {
          id: true, quotationNo: true, status: true, clientId: true, currencyCode: true,
          lines: { orderBy: { id: "asc" }, select: { itemId: true, itemUnitId: true, quantity: true, factor: true, baseQuantity: true, unitPrice: true, totalPrice: true, item: { select: { name: true } }, itemUnit: { select: { unit: { select: { code: true } } } } } },
        },
      });
      if (!quotation) throw new NotFoundError("Quotation");
      if (quotation.status !== "paymentConfirmed") {
        throw new BusinessError("LUBBAY_B2B_NOT_CONFIRMED", `${quotation.quotationNo} is ${quotation.status}: an order is made once its payment is confirmed`);
      }
      await this.assertStock(tx, quotation.lines.map((line) => ({ ...line, name: line.item.name, unitCode: line.itemUnit.unit.code })));
      // Claimed first, so two clicks never make two orders from one quotation.
      const claimed = await tx.lubBayB2BQuotation.updateMany({ where: { id: quotation.id, status: "paymentConfirmed" }, data: { status: "accepted" } });
      if (!claimed.count) throw new BusinessError("LUBBAY_B2B_NOT_CONFIRMED", `An order was just made from ${quotation.quotationNo}`);
      const orderNo = await nextDocumentNumber(tx, { name: "lubbay-b2b-order", period: currentPeriod(), prefix: "LBO" });
      const row = await tx.lubBayB2BOrder.create({
        data: {
          orderNo, quotationId: quotation.id, clientId: quotation.clientId, currencyCode: quotation.currencyCode,
          deliveredTo: body.deliveredTo ?? null, vehiclePlate: body.vehiclePlate ?? null, note: body.note ?? null, createdBy: userId,
          lines: {
            create: quotation.lines.map((line) => ({
              itemId: line.itemId, itemUnitId: line.itemUnitId, quantity: line.quantity, factor: line.factor, baseQuantity: line.baseQuantity,
              unitPrice: line.unitPrice, totalPrice: line.totalPrice,
            })),
          },
        },
        select: { id: true },
      });
      return row.id;
    });
    return this.find(id);
  }

  /** A LUBBAY_B2B approver: takes the goods off central, per pack, soonest expiry first. Final. */
  async approve(id: string, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_B2B");
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayB2BOrder.updateMany({
        where: { id, status: "pending" }, data: { status: "approved", decidedBy: userId, decidedAt: new Date() },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_B2B_ORDER_NOT_PENDING", "Only a pending order can be approved");
      const lines = await tx.lubBayB2BOrderLine.findMany({
        where: { orderId: id }, include: { item: { select: { name: true } }, itemUnit: { select: { unit: { select: { code: true } } } } },
      });
      for (const line of lines) {
        const batches = (await tx.lubBayBatch.findMany({
          where: { itemUnitId: line.itemUnitId, onHand: { gt: 0 } },
          select: { id: true, onHand: true, expirationDate: true, createdAt: true },
        })).sort((a, b) =>
          (a.expirationDate?.getTime() ?? Infinity) - (b.expirationDate?.getTime() ?? Infinity)
          || a.createdAt.getTime() - b.createdAt.getTime());
        let left = D(line.baseQuantity);
        for (const batch of batches) {
          if (left.lessThanOrEqualTo(0)) break;
          const take = left.lessThan(batch.onHand) ? left : D(batch.onHand);
          const taken = await tx.lubBayBatch.updateMany({ where: { id: batch.id, onHand: { gte: take } }, data: { onHand: { decrement: take } } });
          if (!taken.count) continue;
          await tx.lubBayB2BOrderPick.create({ data: { lineId: line.id, batchId: batch.id, quantity: take } });
          await tx.lubBayStockMove.create({
            data: { level: "central", itemId: line.itemId, batchId: batch.id, kind: "b2bSale", quantity: take.negated(), b2bOrderId: id, createdBy: userId },
          });
          left = left.sub(take);
        }
        if (left.greaterThan(0)) {
          throw new BusinessError("LUBBAY_SHORT",
            `Central no longer holds enough ${line.item.name} (${line.itemUnit.unit.code}): ${left.div(line.factor).toDecimalPlaces(2).toString()} short. Receive more stock first.`);
        }
      }
    });
    return this.find(id);
  }

  /**
   * Refused by an approver, or cancelled by whoever raised orders, while
   * pending. Nothing was taken; the quotation is paymentConfirmed again.
   */
  async close(id: string, how: "rejected" | "cancelled", reason: string, userId: string) {
    if (how === "rejected") await assertApprover(this.db, userId, "LUBBAY_B2B");
    await this.db.$transaction(async (tx) => {
      const order = await tx.lubBayB2BOrder.findUnique({ where: { id }, select: { quotationId: true } });
      if (!order) throw new NotFoundError("B2B order");
      const claimed = await tx.lubBayB2BOrder.updateMany({
        where: { id, status: "pending" }, data: { status: how, decidedBy: userId, decidedAt: new Date(), decisionComment: reason },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_B2B_ORDER_NOT_PENDING", `Only a pending order can be ${how}`);
      await tx.lubBayB2BQuotation.updateMany({ where: { id: order.quotationId, status: "accepted" }, data: { status: "paymentConfirmed" } });
    });
    return this.find(id);
  }

  /** B2B sales: every approved order's lines in the period (by the day approved), with totals per currency. */
  async report(query: B2BReportQuery) {
    const lines = await this.db.lubBayB2BOrderLine.findMany({
      where: {
        order: {
          status: "approved", decidedAt: { gte: query.startDate, lte: query.endDate },
          ...(query.clientId ? { clientId: query.clientId } : {}),
        },
        ...(query.search ? { OR: [{ item: { name: { contains: query.search } } }, { order: { orderNo: { contains: query.search } } }] } : {}),
      },
      select: {
        ...lineSelect,
        order: { select: { id: true, orderNo: true, decidedAt: true, currencyCode: true, client: { select: { id: true, name: true, tinNumber: true } }, quotation: { select: { quotationNo: true } } } },
      },
      orderBy: [{ order: { decidedAt: "asc" } }, { id: "asc" }],
    });
    const rows = lines.map(({ order, ...line }) => ({
      ...presentLine(line),
      orderId: order.id, orderNo: order.orderNo, quotationNo: order.quotation.quotationNo, approvedAt: order.decidedAt,
      currencyCode: order.currencyCode, client: order.client,
    }));
    const totals = new Map<string, number>();
    for (const row of rows) totals.set(row.currencyCode ?? "", round2((totals.get(row.currencyCode ?? "") ?? 0) + row.totalPrice));
    return {
      rows,
      totals: [...totals].map(([currencyCode, total]) => ({ currencyCode: currencyCode || null, total })),
      orders: new Set(rows.map((row) => row.orderId)).size,
    };
  }
}
