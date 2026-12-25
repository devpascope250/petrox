import { RIG_SNAPSHOT_SELECT } from "../../shared/trips/rig-snapshot.js";
import { backdatedAt, stamped } from "../../shared/dates/backdate.js";
import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { currentPeriod, nextDocumentNumber, nextSequenceValue } from "../../shared/numbering/index.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { drawFromChosenBatches, receiptBalances, type ClearanceKind } from "../central stock Orders/stock-draw.js";

/**
 * Which pools each kind of order may take from. A TRANSFER is sold here and
 * may take either; a RE-EXPORT leaves the country in bond and must never take
 * fuel whose duties were already paid.
 */
const POOLS: Record<"transfer" | "reExport" | "lend" | "repay", readonly ClearanceKind[]> = {
  transfer: ["cleared", "uncleared"],
  reExport: ["uncleared"],
  lend: ["cleared", "uncleared"],
  repay: ["cleared", "uncleared"],
};
import { unitFactor } from "./unit-factor.js";
import type { ApproveB2BOrderInput, B2BOrderListQuery, CreateB2BOrderInput, CreateLoanOrderInput } from "./b2b.schema.js";
import { borrowOutstanding } from "./fuel-loans.js";
import { assertAuthorized, authorizationState } from "./b2b-authorization.js";

const person = { select: { id: true, firstName: true, lastName: true } } as const;

/** A receipt as the order drawer shows it: the receipt, and for an import its paper trail. */
const receiptDetailSelect = {
  id: true, receiptNumber: true, receiptType: true, sdReference: true, offloadingDate: true, createdAt: true,
  ambQuantity: true, quantityAt20C: true, truckNumber: true, supportingDocUrl: true, unitPrice: true, currencyCode: true,
  deport: { select: { id: true, name: true } },
  destination: { select: { id: true, name: true } },
  supplier: { select: { id: true, name: true } },
  item: { select: { id: true, name: true } },
  t1Validation: {
    select: {
      id: true, sdReference: true, exportingCountry: true, loadingDate: true, supportingDocUrl: true, createdAt: true,
      cargo: { select: { id: true, vesselName: true, blRef: true, receivedDate: true, supportingDocUrl: true } },
      nomination: {
        select: {
          id: true, destination: true, expectedLoadingDate: true,
          ...RIG_SNAPSHOT_SELECT, driverVehicle: {
            select: {
              driver: { select: { names: true, phone: true } },
              vechile: { select: { platNumber: true, truckNumber: true, trailerNumber: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.CentralStockSelect;

const orderSelect = {
  id: true, orderNo: true, documentNo: true, type: true, status: true, currencyCode: true,
  truckPlate: true, trailerPlate: true, driverName: true, driverPhone: true, sealsCount: true,
  destinationCountry: true, customsDocumentNo: true,
  note: true, decidedAt: true, decisionComment: true, createdAt: true, updatedAt: true,
  client: { select: { id: true, name: true, tinNumber: true, location: true, address: true, phone: true } },
  supplier: { select: { id: true, name: true } },
  quotation: { select: { id: true, quotationNo: true, dateDone: true } },
  creator: person,
  decider: person,
  lines: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true, quantity: true, baseQuantity: true, unitPrice: true, totalPrice: true,
      item: { select: { id: true, name: true } },
      unit: { select: { id: true, name: true, code: true } },
      // REPAY: the borrow it pays back. LEND: what has come back so far.
      settlesReceipt: { select: { id: true, receiptNumber: true } },
      recoveries: { select: { id: true, receiptNumber: true, quantityAt20C: true, offloadingDate: true } },
      // The receipts it was drawn from, once approved.
      draws: {
        select: {
          id: true, quantity: true, status: true,
          clearance: { select: { status: true } },
          centralStock: { select: { id: true, receiptNumber: true, deport: { select: { id: true, name: true } } } },
        },
      },
    },
  },
} satisfies Prisma.B2BOrderSelect;

/** The single order, with each draw's full paper trail. The list keeps the light shape above. */
const orderDetailSelect = {
  ...orderSelect,
  lines: {
    ...orderSelect.lines,
    select: {
      ...orderSelect.lines.select,
      // The receipts it was drawn from, once approved — with everything that
      // travels with each: the receipt, its clearance, and for an import the
      // T1, its trip and its cargo, so the drawer can show the whole paper trail.
      draws: {
        orderBy: { createdAt: "asc" },
        select: {
          id: true, quantity: true, status: true, unitPrice: true, approvedAt: true,
          clearance: {
            select: {
              id: true, status: true, quantity: true, dmsReference: true,
              supportingDocUrl: true, dmsDocUrl: true, assessmentDocUrl: true, createdAt: true,
              agent: { select: { names: true } },
            },
          },
          centralStock: { select: receiptDetailSelect },
        },
      },
    },
  },
} satisfies Prisma.B2BOrderSelect;

/**
 * Fuel going out to another company, made from a quotation it took.
 *
 * Nothing leaves stock until the order is approved: approving is where the
 * litres are drawn, inside the same transaction that marks it approved. A
 * pending, refused or cancelled order therefore holds nothing and has nothing
 * to give back.
 */
export class B2BOrderRepository {
  constructor(public db: PrismaClient) {}

  private where(query: B2BOrderListQuery): Prisma.B2BOrderWhereInput {
    const search = query.search;
    return {
      ...(query.type && { type: query.type }),
      ...(query.status && { status: query.status }),
      ...(query.clientId && { clientId: query.clientId }),
      ...(query.supplierId && { supplierId: query.supplierId }),
      ...((query.startDate || query.endDate) && {
        createdAt: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: endOfDay(query.endDate) }) },
      }),
      ...(search && { OR: [
        { orderNo: { contains: search } }, { documentNo: { contains: search } },
        { truckPlate: { contains: search } }, { driverName: { contains: search } },
        { trailerPlate: { contains: search } }, { customsDocumentNo: { contains: search } },
        { client: { name: { contains: search } } }, { supplier: { name: { contains: search } } },
        { quotation: { quotationNo: { contains: search } } },
      ] }),
    };
  }

  list(query: B2BOrderListQuery) {
    const where = this.where(query);
    return this.db.$transaction([
      this.db.b2BOrder.findMany({
        ...paginationArgs(query), where, select: orderSelect,
        orderBy: sortedBy("B2BOrder", query, [{ createdAt: "desc" }, { id: "asc" }]),
      }),
      this.db.b2BOrder.count({ where }),
    ]);
  }

  /** How many sit in each status, over the whole filter, for the tabs. */
  async counts(query: B2BOrderListQuery) {
    const { status: _ignored, ...rest } = query;
    const rows = await this.db.b2BOrder.groupBy({
      by: ["status"], where: this.where(rest as B2BOrderListQuery), _count: { _all: true },
    });
    return Object.fromEntries(rows.map((row) => [row.status, row._count._all]));
  }

  /** One order, with where its signatures stand. */
  async find(id: string) {
    const order = await this.db.b2BOrder.findUnique({ where: { id }, select: orderDetailSelect });
    if (!order) throw new NotFoundError("B2B order");
    const { slots, others, signedCount, requiredCount, complete, signed } = await authorizationState(this.db, order);
    return {
      ...order,
      authorization: {
        signed, signedCount, requiredCount, complete,
        // The image path stays server-side: the document embeds it, the screen needs only who and when.
        slots: slots.map(({ signature, ...slot }) => ({
          ...slot, signature: signature && { signedName: signature.signedName, createdAt: signature.createdAt },
        })),
        others: others.map(({ signatureUrl: _url, ...rest }) => rest),
      },
    };
  }

  /**
   * Makes the order from the quotation and marks the quotation accepted.
   *
   * The lines and prices are **copied**, so the order is what was agreed even
   * if the quotation's figures are later read differently. Each line's litres
   * are worked out now, from the unit's factor at this moment.
   */
  create(input: CreateB2BOrderInput, createdBy: string) {
    return this.db.$transaction(async (tx) => {
      const quotation = await tx.quotation.findUnique({
        where: { id: input.quotationId },
        select: {
          status: true, clientId: true, currencyCode: true, client: { select: { status: true } },
          lines: { select: { itemId: true, unitId: true, quantity: true, unitPrice: true, totalPrice: true } },
        },
      });
      if (!quotation) throw new NotFoundError("Quotation");
      // Paid for first: an order is made only once the total is confirmed covered.
      if (quotation.status !== "paymentConfirmed") {
        throw new BusinessError("PAYMENT_NOT_CONFIRMED",
          quotation.status === "draft" || quotation.status === "sent"
            ? "Confirm the quotation's payment before making the order"
            : `A ${quotation.status} quotation cannot become an order`);
      }
      if (quotation.client.status !== "active") {
        throw new BusinessError("CLIENT_INACTIVE", "This B2B client is inactive");
      }
      const lines = [];
      for (const line of quotation.lines) {
        const factor = await unitFactor(tx, line.itemId, line.unitId);
        lines.push({ ...line, baseQuantity: line.quantity.times(factor) });
      }
      // Claimed before the order is written, so two clerks accepting the same
      // quotation at once cannot both succeed.
      const claimed = await tx.quotation.updateMany({
        where: { id: input.quotationId, status: quotation.status }, data: { status: "accepted" },
      });
      if (claimed.count !== 1) throw new BusinessError("QUOTATION_CLOSED", "This quotation was just accepted");

      const orderNo = await nextDocumentNumber(tx, { name: "b2bOrder", period: currentPeriod(), prefix: "B2B" });
      const documentNo = await printedReference(tx, input.type);
      const at = stamped(backdatedAt(input.createdAt));
      return tx.b2BOrder.create({
        data: {
          ...at,
          orderNo, documentNo, type: input.type, clientId: quotation.clientId, quotationId: input.quotationId,
          currencyCode: quotation.currencyCode, createdBy,
          truckPlate: input.truckPlate ?? null, trailerPlate: input.trailerPlate ?? null,
          driverName: input.driverName ?? null, driverPhone: input.driverPhone ?? null, sealsCount: input.sealsCount ?? null,
          destinationCountry: input.destinationCountry ?? null, customsDocumentNo: input.customsDocumentNo ?? null,
          note: input.note ?? null,
          lines: { create: lines.map((line) => ({ ...line, ...at })) },
        },
        select: orderSelect,
      });
    });
  }

  /**
   * A LEND or REPAY, made directly with a supplier.
   *
   * A REPAY line's product is its borrow receipt's, and it may not promise
   * more than is still owed on that borrow — counting the repayments already
   * raised, approved or not, so the same litres cannot be paid back twice.
   */
  createLoan(input: CreateLoanOrderInput, createdBy: string) {
    return this.db.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUnique({ where: { id: input.supplierId }, select: { name: true, status: true } });
      if (!supplier) throw new NotFoundError("Supplier");
      if (supplier.status !== "active") throw new BusinessError("SUPPLIER_INACTIVE", `${supplier.name} is no longer an active supplier`);

      const lines = [];
      for (const line of input.lines) {
        let itemId = line.itemId;
        if (input.type === "repay") {
          const borrow = await borrowOutstanding(tx, line.settlesReceiptId!);
          if (borrow.supplierId !== input.supplierId) {
            throw new BusinessError("BORROW_OTHER_SUPPLIER", `${borrow.name} was not borrowed from ${supplier.name}`);
          }
          itemId = borrow.itemId;
          const factor = await unitFactor(tx, itemId, line.unitId);
          const litres = round2(line.quantity * factor);
          if (litres > borrow.outstanding) {
            throw new BusinessError("REPAY_TOO_MUCH",
              `${borrow.name} has ${borrow.outstanding.toLocaleString()} L still owed; ${litres.toLocaleString()} L was entered`);
          }
        }
        const factor = await unitFactor(tx, itemId!, line.unitId);
        lines.push({
          itemId: itemId!, unitId: line.unitId, quantity: line.quantity,
          baseQuantity: new Prisma.Decimal(line.quantity).times(factor),
          settlesReceiptId: line.settlesReceiptId ?? null,
        });
      }
      if (new Set(lines.map((line) => `${line.itemId}:${line.settlesReceiptId}`)).size !== lines.length) {
        throw new BusinessError("LINE_REPEATED", "Each product may appear only once");
      }
      const orderNo = await nextDocumentNumber(tx, { name: "b2bOrder", period: currentPeriod(), prefix: "B2B" });
      const at = stamped(backdatedAt(input.createdAt));
      return tx.b2BOrder.create({
        data: {
          ...at,
          orderNo, type: input.type, supplierId: input.supplierId, createdBy,
          note: input.note ?? null, lines: { create: lines.map((line) => ({ ...line, ...at })) },
        },
        select: orderSelect,
      });
    });
  }

  /**
   * For each line, the Central Stock receipts of its product that still have
   * uncleared litres — what the approver picks from. Read fresh: it moves with
   * every other draw.
   */
  async stockFor(id: string) {
    const order = await this.db.b2BOrder.findUnique({
      where: { id },
      select: { type: true, lines: { orderBy: { createdAt: "asc" }, select: {
        id: true, baseQuantity: true, item: { select: { id: true, name: true } } } } },
    });
    if (!order) throw new NotFoundError("B2B order");
    const kinds = POOLS[order.type];
    return Promise.all(order.lines.map(async (line) => ({
      lineId: line.id,
      item: line.item,
      quantity: Number(line.baseQuantity),
      receipts: await receiptBalances(this.db as unknown as Prisma.TransactionClient, line.item.id, kinds),
    })));
  }

  /**
   * Approves it and draws the fuel from the receipts the approver chose.
   *
   * Every line must be named, and its picks must add up to the line's litres
   * exactly — no more, no less. Each pick is held to its receipt's uncleared
   * balance. If anything fails, nothing is drawn and the order stays pending.
   */
  approve(id: string, input: ApproveB2BOrderInput, actedBy: string) {
    return this.db.$transaction(async (tx) => {
      const order = await tx.b2BOrder.findUnique({
        where: { id },
        select: { orderNo: true, type: true, status: true, lines: { select: {
          id: true, itemId: true, baseQuantity: true, totalPrice: true, item: { select: { name: true } } } } },
      });
      if (!order) throw new NotFoundError("B2B order");
      // A TRANSFER or RE-EXPORT is released only once every level has signed.
      if (order.status === "pending") await assertAuthorized(tx, { id, type: order.type, orderNo: order.orderNo });
      await this.claim(tx, id, "approved", actedBy);

      const chosen = new Map(input.lines.map((line) => [line.lineId, line.picks]));
      for (const lineId of chosen.keys()) {
        if (!order.lines.some((line) => line.id === lineId)) throw new NotFoundError("B2B order line");
      }
      for (const line of order.lines) {
        const picks = chosen.get(line.id);
        if (!picks) {
          throw new BusinessError("STOCK_NOT_PICKED", `Pick the receipts ${line.item.name} is taken from`);
        }
        if (picks.some((pick) => !POOLS[order.type].includes(pick.clearance))) {
          throw new BusinessError("STOCK_POOL_REFUSED",
            "A re-export may only take uncleared stock — its duties must not have been paid here");
        }
        const picked = picks.reduce((sum, pick) => sum.plus(pick.quantity), new Prisma.Decimal(0));
        if (!picked.toDecimalPlaces(2).equals(line.baseQuantity.toDecimalPlaces(2))) {
          throw new BusinessError("STOCK_PICK_MISMATCH",
            `${line.item.name} needs ${line.baseQuantity.toNumber().toLocaleString()} L; ` +
            `${picked.toNumber().toLocaleString()} L was picked`);
        }
        // The draw is priced per litre; the line keeps the price as quoted.
        const perLitre = line.totalPrice && !line.baseQuantity.isZero()
          ? line.totalPrice.dividedBy(line.baseQuantity).toDecimalPlaces(2).toNumber()
          : 0;
        await drawFromChosenBatches(tx, {
          itemId: line.itemId, picks, unitPrice: perLitre,
          createdBy: actedBy, approvedBy: actedBy, status: "approved", b2bOrderLineId: line.id,
        });
      }
      return tx.b2BOrder.findUniqueOrThrow({ where: { id }, select: orderSelect });
    }, { isolationLevel: "Serializable" });
  }

  /**
   * Refused or withdrawn while still pending. Nothing was drawn, so nothing is
   * given back. The quotation stays accepted: a new offer is a new quotation.
   */
  decline(id: string, status: "rejected" | "cancelled", comment: string, actedBy: string) {
    return this.db.$transaction(async (tx) => {
      await this.claim(tx, id, status, actedBy, comment);
      return tx.b2BOrder.findUniqueOrThrow({ where: { id }, select: orderSelect });
    });
  }

  /** Moves a pending order on, refusing one somebody else already decided. */
  private async claim(
    tx: Prisma.TransactionClient, id: string, status: "approved" | "rejected" | "cancelled",
    actedBy: string, comment?: string,
  ) {
    const moved = await tx.b2BOrder.updateMany({
      where: { id, status: "pending" },
      data: { status, decidedBy: actedBy, decidedAt: new Date(), decisionComment: comment ?? null },
    });
    if (moved.count !== 1) {
      const current = await tx.b2BOrder.findUnique({ where: { id }, select: { status: true } });
      if (!current) throw new NotFoundError("B2B order");
      throw new BusinessError("B2B_ORDER_DECIDED", `This order is already ${current.status}`);
    }
  }
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * The reference a TRANSFER or RE-EXPORT is printed under: `TOO-01/30/11/26`
 * or `REEX-01/30/11/26` — the type's own gap-free count for the year, then the
 * day it was raised as dd/mm/yy. Inside the transaction that writes the order.
 */
async function printedReference(tx: Prisma.TransactionClient, type: "transfer" | "reExport", now = new Date()) {
  const prefix = type === "transfer" ? "TOO" : "REEX";
  const value = await nextSequenceValue(tx, `b2b-${prefix}`, currentPeriod(now));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${prefix}-${pad(value)}/${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${String(now.getFullYear()).slice(-2)}`;
}

/** A date filter's end day, inclusive. */
function endOfDay(date: Date) {
  const end = new Date(date);
  end.setUTCHours(23, 59, 59, 999);
  return end;
}
