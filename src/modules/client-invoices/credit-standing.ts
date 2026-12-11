import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { billable } from "./client-invoices.js";

type Db = PrismaClient | Prisma.TransactionClient;
const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const money = (n: Prisma.Decimal | number) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
/** Today in Kigali, as the UTC midnight a @db.Date column holds. */
const today = () => new Date(`${new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10)}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);

export interface CreditStanding {
  /** Sticky: an invoice went overdue; only a person unblocks it. */
  blocked: { at: string; reason: string } | null;
  /** Lifts by itself once paid: an invoice past its due date. */
  due: Array<{ invoiceNo: string; dueOn: string; balance: number }>;
  limit: number | null;
  /** What the client owes now: unpaid approved invoices, invoices waiting approval, sales not invoiced yet. */
  exposure: number;
  /** Room left under the limit; null = no limit. */
  available: number | null;
  /** Why an invoiced card cannot buy now, or null. */
  stop: { code: "CLIENT_CREDIT_BLOCKED" | "CLIENT_INVOICE_DUE" | "CLIENT_CREDIT_LIMIT"; message: string } | null;
  unblocked: { at: string; by: string | null; note: string | null } | null;
}

/**
 * Where a post-paid client stands for buying on their invoiced cards (Postpay,
 * Loyalty). An invoice that went overdue since the last manual unblock blocks
 * the client — written down here, the first time anyone looks — and the block
 * stays after payment until someone lifts it. An invoice past its due date
 * locks them until it is paid. A limit locks them when what they owe would
 * pass it.
 */
export async function creditStanding(db: Db, clientId: string, adding: Prisma.Decimal | number = 0, exceptSaleId?: string): Promise<CreditStanding> {
  const client = await db.client.findUnique({
    where: { id: clientId },
    select: { name: true, creditLimit: true, creditBlockedAt: true, creditBlockReason: true, creditUnblockedAt: true, creditUnblockedBy: true, creditUnblockNote: true },
  });
  if (!client) throw new NotFoundError("Client");
  const day = today();
  const unpaid = await db.clientInvoice.findMany({
    where: { clientId, status: "approved", paidAt: null, dueOn: { lte: day } },
    select: { invoiceNo: true, dueOn: true, overdueOn: true, amountDue: true, paidAmount: true },
    orderBy: { dueOn: "asc" },
  });
  let blocked = client.creditBlockedAt ? { at: client.creditBlockedAt.toISOString(), reason: client.creditBlockReason ?? "blocked" } : null;
  if (!blocked) {
    const since = client.creditUnblockedAt ? iso(client.creditUnblockedAt) : null;
    const after = (d: Date | null) => d !== null && d <= day && (!since || iso(d) > since);
    let late: { invoiceNo: string; overdueOn: Date | null } | undefined = unpaid.find((i) => after(i.overdueOn));
    let paidLate = false;
    if (!late) {
      // Paid, but only once it was already overdue: that still blocks until someone unblocks.
      // Old-system payments (OLD-IP-…) are history and never block.
      const settled = await db.clientInvoice.findMany({
        where: { clientId, status: "approved", paidAt: { not: null }, overdueOn: { lte: day, ...(since ? { gt: new Date(`${since}T00:00:00Z`) } : {}) },
          allocations: { some: { payment: { paymentNo: { not: { startsWith: "OLD-IP-" } } } } } },
        select: { invoiceNo: true, overdueOn: true, paidAt: true }, orderBy: { overdueOn: "asc" },
      });
      late = settled.find((i) => iso(new Date(i.paidAt!.getTime() + 2 * 3600_000)) >= iso(i.overdueOn!));
      paidLate = Boolean(late);
    }
    if (late) {
      const reason = `${late.invoiceNo} ${paidLate ? "paid after it went overdue on" : "overdue since"} ${iso(late.overdueOn!)}`;
      const at = new Date();
      // Only the first to see it writes it.
      await db.client.updateMany({ where: { id: clientId, creditBlockedAt: null }, data: { creditBlockedAt: at, creditBlockReason: reason } });
      blocked = { at: at.toISOString(), reason };
    }
  }
  const due = unpaid
    .filter((i) => !(i.overdueOn && i.overdueOn <= day))
    .map((i) => ({ invoiceNo: i.invoiceNo, dueOn: iso(i.dueOn!), balance: Number(D(i.amountDue).sub(i.paidAmount)) }));

  const [owed, waiting, open] = await Promise.all([
    db.clientInvoice.aggregate({ where: { clientId, status: "approved", paidAt: null }, _sum: { amountDue: true, paidAmount: true } }),
    db.clientInvoice.aggregate({ where: { clientId, status: "pending" }, _sum: { amountDue: true } }),
    db.generalTransaction.aggregate({ where: { ...billable(clientId), ...(exceptSaleId ? { id: { not: exceptSaleId } } : {}) }, _sum: { amount: true, discountAmount: true, subsidyAmount: true } }),
  ]);
  const exposure = D(owed._sum.amountDue ?? 0).sub(owed._sum.paidAmount ?? 0)
    .add(waiting._sum.amountDue ?? 0)
    .add(D(open._sum.amount ?? 0).sub(open._sum.discountAmount ?? 0).sub(open._sum.subsidyAmount ?? 0));
  const limit = client.creditLimit;
  const available = limit === null ? null : D(limit).sub(exposure);

  let stop: CreditStanding["stop"] = null;
  const who = client.name ?? "This client";
  if (blocked) stop = { code: "CLIENT_CREDIT_BLOCKED", message: `${who} is blocked: ${blocked.reason}. Head office must unblock them.` };
  else if (due.length) stop = { code: "CLIENT_INVOICE_DUE", message: `${who} has ${due[0]!.invoiceNo} due since ${due[0]!.dueOn}: the cards unlock once it is paid` };
  else if (available !== null && (available.lte(0) || available.lt(D(adding)))) {
    stop = { code: "CLIENT_CREDIT_LIMIT", message: `${who} has reached the credit limit (${money(limit!)}): ${money(Prisma.Decimal.max(available!, 0))} left` };
  }
  return {
    blocked, due, limit: limit === null ? null : Number(limit), exposure: Number(exposure), available: available === null ? null : Number(available), stop,
    unblocked: client.creditUnblockedAt ? { at: client.creditUnblockedAt.toISOString(), by: client.creditUnblockedBy, note: client.creditUnblockNote } : null,
  };
}

/** Refuses a sale on an invoiced card when the client may not buy on credit now. */
export async function assertMayBuyOnCredit(db: Db, clientId: string, amount: Prisma.Decimal | number = 0, exceptSaleId?: string) {
  const standing = await creditStanding(db, clientId, amount, exceptSaleId);
  if (standing.stop) {
    throw new BusinessError(standing.stop.code, standing.stop.message, 422, {
      blocked: standing.blocked, due: standing.due, limit: standing.limit, available: standing.available,
    });
  }
}

/** Lifts a block. Invoices already overdue no longer block; one going overdue later does. */
export async function unblockCredit(db: Db, clientId: string, userId: string, note: string) {
  const done = await db.client.updateMany({
    where: { id: clientId, creditBlockedAt: { not: null } },
    data: { creditBlockedAt: null, creditBlockReason: null, creditUnblockedAt: new Date(), creditUnblockedBy: userId, creditUnblockNote: note },
  });
  if (done.count !== 1) throw new BusinessError("CLIENT_NOT_BLOCKED", "This client is not blocked");
}
