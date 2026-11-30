import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/index.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { unitFactor } from "./unit-factor.js";
import type { QuotationInput, QuotationListQuery, QuotationStatusInput } from "./b2b.schema.js";

const person = { select: { id: true, firstName: true, lastName: true } } as const;

export const quotationSelect = {
  id: true, quotationNo: true, dateDone: true, currencyCode: true, status: true, note: true,
  createdAt: true, updatedAt: true,
  client: { select: { id: true, name: true, tinNumber: true, location: true, address: true, phone: true } },
  creator: person,
  order: { select: { id: true, orderNo: true, type: true, status: true } },
  lines: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true, quantity: true, unitPrice: true, totalPrice: true,
      item: { select: { id: true, name: true } },
      unit: { select: { id: true, name: true, code: true } },
    },
  },
} satisfies Prisma.QuotationSelect;

/** Only these may still be changed; once taken, refused or withdrawn it is history. */
const OPEN = ["draft", "sent"] as const;

/** The moves a quotation may make by hand, from where it is now. */
const MOVES: Record<QuotationStatusInput["status"], readonly string[]> = {
  sent: ["draft"],
  rejected: ["sent"],
  cancelled: ["draft", "sent"],
};

export class QuotationRepository {
  constructor(public db: PrismaClient) {}

  private where(query: QuotationListQuery): Prisma.QuotationWhereInput {
    const search = query.search;
    return {
      ...(query.status && { status: query.status }),
      ...(query.clientId && { clientId: query.clientId }),
      ...((query.startDate || query.endDate) && {
        dateDone: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: query.endDate }) },
      }),
      ...(search && { OR: [
        { quotationNo: { contains: search } }, { note: { contains: search } },
        { client: { name: { contains: search } } }, { client: { tinNumber: { contains: search } } },
      ] }),
    };
  }

  list(query: QuotationListQuery) {
    const where = this.where(query);
    return this.db.$transaction([
      this.db.quotation.findMany({
        ...paginationArgs(query), where, select: quotationSelect,
        orderBy: [{ dateDone: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      }),
      this.db.quotation.count({ where }),
    ]);
  }

  /** How many sit in each status, over the whole filter, for the tabs. */
  async counts(query: QuotationListQuery) {
    const { status: _ignored, ...rest } = query;
    const rows = await this.db.quotation.groupBy({
      by: ["status"], where: this.where(rest as QuotationListQuery), _count: { _all: true },
    });
    return Object.fromEntries(rows.map((row) => [row.status, row._count._all]));
  }

  async find(id: string) {
    const quotation = await this.db.quotation.findUnique({ where: { id }, select: quotationSelect });
    if (!quotation) throw new NotFoundError("Quotation");
    return quotation;
  }

  create(input: QuotationInput, createdBy: string) {
    return this.db.$transaction(async (tx) => {
      const lines = await this.prepare(tx, input);
      // Inside the transaction, which is what makes the number gap-free.
      const quotationNo = await nextDocumentNumber(tx, {
        name: "quotation", period: currentPeriod(), prefix: "QTN",
      });
      return tx.quotation.create({
        data: {
          quotationNo, clientId: input.clientId, dateDone: input.dateDone,
          currencyCode: input.currencyCode ?? null, note: input.note ?? null, createdBy,
          lines: { create: lines },
        },
        select: quotationSelect,
      });
    });
  }

  /** Rewrites it — lines and all — while it is still a draft or only sent. */
  update(id: string, input: QuotationInput) {
    return this.db.$transaction(async (tx) => {
      const current = await tx.quotation.findUnique({ where: { id }, select: { status: true } });
      if (!current) throw new NotFoundError("Quotation");
      if (!(OPEN as readonly string[]).includes(current.status)) {
        throw new BusinessError("QUOTATION_CLOSED", `A ${current.status} quotation can no longer be changed`);
      }
      const lines = await this.prepare(tx, input);
      await tx.quotationLine.deleteMany({ where: { quotationId: id } });
      return tx.quotation.update({
        where: { id },
        data: {
          clientId: input.clientId, dateDone: input.dateDone,
          currencyCode: input.currencyCode ?? null, note: input.note ?? null,
          lines: { create: lines },
        },
        select: quotationSelect,
      });
    });
  }

  async changeStatus(id: string, input: QuotationStatusInput) {
    const current = await this.db.quotation.findUnique({ where: { id }, select: { status: true, note: true } });
    if (!current) throw new NotFoundError("Quotation");
    if (!MOVES[input.status].includes(current.status)) {
      throw new BusinessError("QUOTATION_MOVE", `A ${current.status} quotation cannot be marked ${input.status}`);
    }
    // The reason is kept on the note, below what was there, rather than lost.
    const note = input.comment
      ? [current.note, `${input.status}: ${input.comment}`].filter(Boolean).join("\n")
      : current.note;
    return this.db.quotation.update({
      where: { id }, data: { status: input.status, note }, select: quotationSelect,
    });
  }

  /**
   * Checks what a quotation names and works out each line's total.
   *
   * The client must be active, the currency on record, and every unit set up
   * for its item — a unit with no factor could not be drawn from stock later,
   * so it is refused now rather than at approval.
   */
  private async prepare(tx: Prisma.TransactionClient, input: QuotationInput) {
    const client = await tx.b2BClient.findUnique({ where: { id: input.clientId }, select: { status: true } });
    if (!client) throw new NotFoundError("B2B client");
    if (client.status !== "active") throw new BusinessError("CLIENT_INACTIVE", "This B2B client is inactive");
    if (input.currencyCode) {
      const currency = await tx.currency.findFirst({ where: { code: input.currencyCode }, select: { id: true } });
      if (!currency) throw new BusinessError("CURRENCY_UNKNOWN", `"${input.currencyCode}" is not a currency on record`);
    }
    for (const line of input.lines) await unitFactor(tx, line.itemId, line.unitId);
    return input.lines.map((line) => ({
      itemId: line.itemId, unitId: line.unitId, quantity: line.quantity,
      unitPrice: line.unitPrice ?? null,
      totalPrice: line.unitPrice === undefined
        ? null
        : new Prisma.Decimal(line.quantity).times(line.unitPrice).toDecimalPlaces(2),
    }));
  }
}
