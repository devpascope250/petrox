import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/index.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { drawStock } from "../central stock Orders/stock-draw.js";
import { unitFactor } from "./unit-factor.js";
import type { B2BOrderListQuery, CreateB2BOrderInput } from "./b2b.schema.js";

const person = { select: { id: true, firstName: true, lastName: true } } as const;

const orderSelect = {
  id: true, orderNo: true, type: true, status: true, currencyCode: true,
  truckPlate: true, trailerPlate: true, destinationCountry: true, customsDocumentNo: true,
  note: true, decidedAt: true, decisionComment: true, createdAt: true, updatedAt: true,
  client: { select: { id: true, name: true, tinNumber: true, location: true, address: true, phone: true } },
  quotation: { select: { id: true, quotationNo: true, dateDone: true } },
  creator: person,
  decider: person,
  lines: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true, quantity: true, baseQuantity: true, unitPrice: true, totalPrice: true,
      item: { select: { id: true, name: true } },
      unit: { select: { id: true, name: true, code: true } },
      // The batches it was drawn from, once approved.
      draws: {
        select: {
          id: true, quantity: true, status: true,
          centralStock: { select: { id: true, receiptNumber: true, deport: { select: { id: true, name: true } } } },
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
      ...((query.startDate || query.endDate) && {
        createdAt: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: endOfDay(query.endDate) }) },
      }),
      ...(search && { OR: [
        { orderNo: { contains: search } }, { truckPlate: { contains: search } },
        { trailerPlate: { contains: search } }, { customsDocumentNo: { contains: search } },
        { client: { name: { contains: search } } }, { quotation: { quotationNo: { contains: search } } },
      ] }),
    };
  }

  list(query: B2BOrderListQuery) {
    const where = this.where(query);
    return this.db.$transaction([
      this.db.b2BOrder.findMany({
        ...paginationArgs(query), where, select: orderSelect,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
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

  async find(id: string) {
    const order = await this.db.b2BOrder.findUnique({ where: { id }, select: orderSelect });
    if (!order) throw new NotFoundError("B2B order");
    return order;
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
      if (quotation.status !== "draft" && quotation.status !== "sent") {
        throw new BusinessError("QUOTATION_CLOSED", `A ${quotation.status} quotation cannot become an order`);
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
      return tx.b2BOrder.create({
        data: {
          orderNo, type: input.type, clientId: quotation.clientId, quotationId: input.quotationId,
          currencyCode: quotation.currencyCode, createdBy,
          truckPlate: input.truckPlate ?? null, trailerPlate: input.trailerPlate ?? null,
          destinationCountry: input.destinationCountry ?? null, customsDocumentNo: input.customsDocumentNo ?? null,
          note: input.note ?? null,
          lines: { create: lines },
        },
        select: orderSelect,
      });
    });
  }

  /**
   * Approves it and draws the fuel: uncleared stock, oldest batch first, one
   * line at a time. If any line cannot be served the whole approval rolls back
   * and the order stays pending.
   */
  approve(id: string, actedBy: string) {
    return this.db.$transaction(async (tx) => {
      const order = await tx.b2BOrder.findUnique({
        where: { id },
        select: { status: true, lines: { select: { id: true, itemId: true, baseQuantity: true, totalPrice: true } } },
      });
      if (!order) throw new NotFoundError("B2B order");
      await this.claim(tx, id, "approved", actedBy);
      for (const line of order.lines) {
        // The draw is priced per litre; the line keeps the price as quoted.
        const perLitre = line.totalPrice && !line.baseQuantity.isZero()
          ? line.totalPrice.dividedBy(line.baseQuantity).toDecimalPlaces(2).toNumber()
          : 0;
        await drawStock(tx, {
          itemId: line.itemId, quantity: line.baseQuantity.toNumber(), unitPrice: perLitre,
          orderType: "b2b", createdBy: actedBy, approvedBy: actedBy, status: "approved",
          b2bOrderLineId: line.id,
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

/** A date filter's end day, inclusive. */
function endOfDay(date: Date) {
  const end = new Date(date);
  end.setUTCHours(23, 59, 59, 999);
  return end;
}
