import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { D, day, userName, type Db } from "./lubbay-shared.js";
import type { PaymentBody, PaymentListQuery, PayableQuery } from "./lubbay.schema.js";

const round = (n: number) => Math.round(n * 100) / 100;
const accountRef = { select: { id: true, code: true, name: true, type: true } } as const;

const paymentSelect = {
  id: true, amount: true, paidOn: true, reference: true, note: true, status: true, createdAt: true,
  cancelledAt: true, cancelReason: true,
  account: accountRef, creator: userName, canceller: userName,
  receipt: { select: { id: true, receiptNo: true, supplier: { select: { id: true, name: true } } } },
} satisfies Prisma.LubBayPoPaymentSelect;

const present = ({ amount, paidOn, ...row }: Prisma.LubBayPoPaymentGetPayload<{ select: typeof paymentSelect }>) => ({
  ...row, amount: Number(amount), paidOn: day(paidOn),
});

/** What a P.O costs (quantity × U.P over its lines), what is paid on it, and what is left. */
export async function poBalances(db: Db, receiptIds: string[]) {
  const ids = [...new Set(receiptIds)];
  const [lines, paid] = await Promise.all([
    db.lubBayReceiptLine.findMany({ where: { receiptId: { in: ids } }, select: { receiptId: true, quantity: true, unitPrice: true } }),
    db.lubBayPoPayment.groupBy({ by: ["receiptId"], where: { receiptId: { in: ids }, status: "active" }, _sum: { amount: true } }),
  ]);
  const totals = new Map<string, Prisma.Decimal>();
  for (const line of lines) {
    if (line.unitPrice === null) continue;
    totals.set(line.receiptId, (totals.get(line.receiptId) ?? D(0)).add(line.quantity.mul(line.unitPrice).toDecimalPlaces(2)));
  }
  const paidBy = new Map(paid.map((row) => [row.receiptId, row._sum.amount ?? D(0)]));
  return new Map(ids.map((id) => {
    const total = totals.get(id) ?? D(0);
    const done = paidBy.get(id) ?? D(0);
    const balance = total.sub(done);
    return [id, {
      total: Number(total), paid: Number(done), balance: Number(balance),
      payState: done.lessThanOrEqualTo(0) ? ("unpaid" as const) : balance.lessThanOrEqualTo(0) ? ("paid" as const) : ("part" as const),
    }];
  }));
}

/**
 * Pay PO: paying the supplier for a P.O, in as many goes as it takes (cash
 * today, MoMo next week), from a company account. A P.O can be paid once it
 * is approved — awaiting delivery or delivered — and never past its total.
 * Opening stock is not bought, so it is never paid. A payment entered
 * wrongly is cancelled with a reason; it stays on record.
 */
export class LubBayPoPayments {
  constructor(private db: PrismaClient) {}

  async list(query: PaymentListQuery) {
    const where: Prisma.LubBayPoPaymentWhereInput = {
      paidOn: { gte: query.startDate, lte: query.endDate },
      ...(query.status ? { status: query.status } : {}),
      ...(query.accountId ? { accountId: query.accountId } : {}),
      ...(query.supplierId ? { receipt: { supplierId: query.supplierId } } : {}),
      ...(query.receiptId ? { receiptId: query.receiptId } : {}),
      ...(query.search ? {
        OR: [
          { receipt: { receiptNo: { contains: query.search } } },
          { receipt: { supplier: { name: { contains: query.search } } } },
          { reference: { contains: query.search } },
        ],
      } : {}),
    };
    const [rows, total, sum] = await this.db.$transaction([
      this.db.lubBayPoPayment.findMany({ ...paginationArgs(query), where, select: paymentSelect, orderBy: sortedBy("LubBayPoPayment", query, [{ paidOn: "desc" }, { createdAt: "desc" }])}),
      this.db.lubBayPoPayment.count({ where }),
      this.db.lubBayPoPayment.aggregate({ where: { ...where, status: "active" }, _sum: { amount: true } }),
    ]);
    return { ...paginatedData(rows.map(present), total, query), totalPaid: Number(sum._sum.amount ?? 0) };
  }

  /** P.Os that still owe something, newest first — what the Pay dialog picks from. */
  async payable(query: PayableQuery) {
    const receipts = await this.db.lubBayReceipt.findMany({
      where: {
        type: "supplier", status: { in: ["approved", "delivered"] },
        ...(query.startDate || query.endDate ? { createdAt: { gte: query.startDate, lte: query.endDate } } : {}),
        ...(query.search ? { OR: [{ receiptNo: { contains: query.search } }, { supplier: { name: { contains: query.search } } }, { reference: { contains: query.search } }] } : {}),
      },
      select: { id: true, receiptNo: true, status: true, reference: true, createdAt: true, receivedDate: true, supplier: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    const balances = await poBalances(this.db, receipts.map((row) => row.id));
    const owing = receipts
      .map(({ receivedDate, ...row }) => ({ ...row, receivedDate: day(receivedDate), ...balances.get(row.id)! }))
      .filter((row) => row.balance > 0);
    const start = (query.page - 1) * query.pageSize;
    return paginatedData(owing.slice(start, start + query.pageSize), owing.length, query);
  }

  async find(id: string) {
    const row = await this.db.lubBayPoPayment.findUnique({ where: { id }, select: paymentSelect });
    if (!row) throw new NotFoundError("Payment");
    return present(row);
  }

  async create(body: PaymentBody, userId: string) {
    const account = await this.db.companyAccount.findUnique({ where: { id: body.accountId }, select: { name: true, status: true, requiredReference: true } });
    if (!account) throw new NotFoundError("Account");
    if (account.status !== "active") throw new BusinessError("ACCOUNT_INACTIVE", `${account.name} is switched off`);
    if (account.requiredReference && !body.reference) throw new BusinessError("PAYMENT_REFERENCE_REQUIRED", `${account.name} needs a reference (slip or transaction number)`);
    const id = await this.db.$transaction(async (tx) => {
      const receipt = await tx.lubBayReceipt.findUnique({ where: { id: body.receiptId }, select: { receiptNo: true, type: true, status: true } });
      if (!receipt) throw new NotFoundError("P.O");
      if (receipt.type !== "supplier") throw new BusinessError("LUBBAY_PAY_OPENING", `${receipt.receiptNo} is opening stock — nothing was bought, so nothing is paid`);
      if (receipt.status !== "approved" && receipt.status !== "delivered") {
        throw new BusinessError("LUBBAY_PAY_NOT_APPROVED", `${receipt.receiptNo} is ${receipt.status}: only an approved P.O can be paid`);
      }
      // Touching the P.O locks it, so two payments at once cannot both fit in the same balance.
      await tx.lubBayReceipt.update({ where: { id: body.receiptId }, data: { updatedAt: new Date() } });
      const { balance } = (await poBalances(tx, [body.receiptId])).get(body.receiptId)!;
      if (body.amount > round(balance)) {
        throw new BusinessError("LUBBAY_PAY_TOO_MUCH", `${receipt.receiptNo} owes ${round(balance).toLocaleString("en")} — no more than that can be paid`);
      }
      const row = await tx.lubBayPoPayment.create({
        data: {
          receiptId: body.receiptId, amount: body.amount, paidOn: body.paidOn, accountId: body.accountId,
          reference: body.reference ?? null, note: body.note ?? null, createdBy: userId,
        },
        select: { id: true },
      });
      return row.id;
    });
    return this.find(id);
  }

  async cancel(id: string, reason: string, userId: string) {
    const claimed = await this.db.lubBayPoPayment.updateMany({
      where: { id, status: "active" }, data: { status: "cancelled", cancelledBy: userId, cancelledAt: new Date(), cancelReason: reason },
    });
    if (!claimed.count) throw new BusinessError("LUBBAY_PAYMENT_NOT_ACTIVE", "Only a payment in force can be cancelled");
    return this.find(id);
  }

  /** The company accounts a payment can come from. */
  accounts() {
    return this.db.companyAccount.findMany({
      where: { status: "active", type: { not: "coupon" } },
      select: { ...accountRef.select, requiredReference: true, siteId: true },
      orderBy: [{ name: "asc" }],
    });
  }
}
