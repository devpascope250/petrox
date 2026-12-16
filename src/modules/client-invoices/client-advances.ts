/**
 * A client's advance (old Invoice Payment → "ADVANCE BALANCE") is their wallet,
 * told apart by where each piece came from.
 *
 * Every money-in on the wallet is one advance, named by its payment reference
 * (old tbl_client_advance_detail.payment_ref): an invoice paid over its amount,
 * a wallet deposit, an advance carried over from the old system. Every money-out
 * draws on them oldest first (FIFO), unless it names the one it drew from
 * (walletTransaction.advanceOfId, Use Advance → Manual Selection). Replaying the
 * history in order gives what is left of each, so the advances always add up to
 * the wallet and nothing is ever rewritten.
 */
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";

type Db = PrismaClient | Prisma.TransactionClient;
const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const ZERO = D(0);

export interface Advance {
  /** The money-in it is (walletTransaction.id). */
  id: string;
  /** The payment reference it is known by. */
  reference: string;
  /** The invoice whose overpayment it was, when it was one. */
  sourceInvoiceNo: string | null;
  receivedAt: Date;
  original: Prisma.Decimal;
  used: Prisma.Decimal;
  remaining: Prisma.Decimal;
}

/** One draw an amount would make, oldest first. */
export interface Draw {
  advance: Advance;
  amount: Prisma.Decimal;
}

/** Every advance of the wallet, oldest first, with what is left of it. */
export async function advancesOf(db: Db, walletId: string): Promise<Advance[]> {
  const rows = await db.walletTransaction.findMany({
    where: { clientWalletId: walletId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, direction: true, amount: true, referenceId: true, createdAt: true, advanceOfId: true, type: true },
  });
  const inIds = rows.filter((r) => r.direction === "IN").map((r) => r.id);
  const [payments, deposits] = inIds.length
    ? await Promise.all([
        db.clientInvoicePayment.findMany({
          where: { walletTransactionId: { in: inIds } },
          select: { walletTransactionId: true, reference: true, paymentNo: true, allocations: { orderBy: { createdAt: "asc" }, take: 1, select: { invoice: { select: { invoiceNo: true } } } } },
        }),
        db.walletDeposit.findMany({ where: { walletTransactionId: { in: inIds } }, select: { walletTransactionId: true, reference: true, depositNo: true } }),
      ])
    : [[], []];
  const byPayment = new Map(payments.map((p) => [p.walletTransactionId!, p]));
  const byDeposit = new Map(deposits.map((d) => [d.walletTransactionId!, d]));

  const advances: Advance[] = [];
  const byId = new Map<string, Advance>();
  for (const r of rows) {
    const amount = D(r.amount);
    if (r.direction === "IN") {
      const p = byPayment.get(r.id);
      const dep = byDeposit.get(r.id);
      // Carried over from the old system as "payment_ref / source invoice".
      const [oldRef, oldInvoice] = (r.referenceId ?? "").split(" / ");
      const a: Advance = {
        id: r.id,
        reference: p ? (p.reference ?? p.paymentNo) : dep ? (dep.reference ?? dep.depositNo) : oldRef || r.referenceId || r.type,
        sourceInvoiceNo: p ? (p.allocations[0]?.invoice.invoiceNo ?? null) : dep ? null : (oldInvoice ?? null),
        receivedAt: r.createdAt,
        original: amount,
        used: ZERO,
        remaining: amount,
      };
      advances.push(a);
      byId.set(a.id, a);
      continue;
    }
    let left = amount;
    const named = r.advanceOfId ? byId.get(r.advanceOfId) : undefined;
    for (const a of named ? [named, ...advances.filter((x) => x !== named)] : advances) {
      if (left.lte(0)) break;
      const take = Prisma.Decimal.min(a.remaining, left);
      if (take.lte(0)) continue;
      a.remaining = a.remaining.sub(take);
      a.used = a.used.add(take);
      left = left.sub(take);
    }
  }
  return advances;
}

/** What taking `amount` would draw: from the one named, else oldest first. Null when there is not enough. */
export function drawsFor(advances: Advance[], amount: Prisma.Decimal, advanceId?: string | null): Draw[] | null {
  const pool = advanceId ? advances.filter((a) => a.id === advanceId) : advances;
  const draws: Draw[] = [];
  let left = amount;
  for (const a of pool) {
    if (left.lte(0)) break;
    const take = Prisma.Decimal.min(a.remaining, left);
    if (take.lte(0)) continue;
    draws.push({ advance: a, amount: take });
    left = left.sub(take);
  }
  return left.gt(0) ? null : draws;
}

/** The client's wallet that holds the advance: the oldest active one (as payments use). */
export function advanceWallet(db: Db, clientId: string) {
  return db.clientWallet.findFirst({ where: { clientId, status: "active" }, orderBy: { createdAt: "asc" }, select: { id: true, amount: true } });
}
