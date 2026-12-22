import { Prisma } from "../../../prisma/generated/prisma/client.js";

/**
 * LubBay sales on a client invoice. A bay sale (products, services, or both)
 * whose net — total less its discount — was not all paid at the bay leaves the
 * rest on the client's credit (Bay Credits). That rest is billed like a fuel
 * credit sale: one invoice line per sale, `bay` for products, `service` when
 * the sale is only services. The sale then carries the invoice's id; a line
 * taken off, or the invoice rejected or cancelled, frees it again. The old
 * system did the same (tbl_invoice types 2 and 3).
 */

type Db = Prisma.TransactionClient | { lubBaySale: Prisma.TransactionClient["lubBaySale"] };
const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);

/** Approved, the client's, not on an invoice yet, and — for a period — sold in it. */
export const bayBillable = (clientId: string, from?: Date, to?: Date): Prisma.LubBaySaleWhereInput => ({
  clientId, status: "approved", invoiceId: null,
  ...(from && to ? { saleDate: { gte: from, lte: to } } : {}),
});

export const baySaleSelect = {
  id: true, saleNo: true, saleDate: true, plate: true, total: true, discount: true,
  site: { select: { name: true } },
  lines: { orderBy: { id: "asc" }, select: { quantity: true, unitPrice: true, total: true, isService: true, item: { select: { name: true } }, itemUnit: { select: { unit: { select: { code: true } } } } } },
  payments: { select: { amount: true } },
} satisfies Prisma.LubBaySaleSelect;
export type BaySale = Prisma.LubBaySaleGetPayload<{ select: typeof baySaleSelect }>;

/** What was paid at the bay, and what is left on credit (never below zero). */
export function bayCreditOf(sale: { total: Prisma.Decimal; discount: Prisma.Decimal; payments: Array<{ amount: Prisma.Decimal }> }) {
  const paid = sale.payments.reduce((t, p) => t.add(p.amount), D(0));
  const credit = D(sale.total).sub(sale.discount).sub(paid);
  return { paid, credit: credit.gt(0) ? credit : D(0) };
}

/** The sales of a client (and period) with something left on credit and on no invoice. */
export async function bayCreditSales(db: Db, clientId: string, from?: Date, to?: Date, take?: number) {
  const sales = await db.lubBaySale.findMany({
    where: bayBillable(clientId, from, to), select: baySaleSelect, orderBy: [{ saleDate: "asc" }, { createdAt: "asc" }, { id: "asc" }], ...(take ? { take } : {}),
  });
  return sales.filter((s) => bayCreditOf(s).credit.gte(0.01));
}

const qty = (n: Prisma.Decimal) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

/**
 * The invoice line for a bay sale. `amount` is the sale less what was paid at
 * the bay, `discount` the sale's own discount: what is due is exactly its credit.
 * One line of the sale keeps its quantity and price; several are named in the
 * product text and the line counts as one.
 */
export function bayLineOf(s: BaySale) {
  const { paid } = bayCreditOf(s);
  const only = s.lines.length === 1 ? s.lines[0]! : null;
  const what = s.lines.map((l) => `${l.item.name} ×${qty(l.quantity)}${l.isService ? "" : ` ${l.itemUnit.unit.code}`}`).join(", ");
  const product = `${s.saleNo}: ${what}${paid.gt(0) ? ` (${qty(paid)} paid at the bay)` : ""}`;
  return {
    kind: (s.lines.length && s.lines.every((l) => l.isService) ? "service" : "bay") as "service" | "bay",
    transactionId: null, baySaleId: s.id, saleDate: s.saleDate, siteName: s.site.name.slice(0, 191), plate: s.plate?.slice(0, 64) ?? null, card: null,
    product: product.length > 191 ? `${product.slice(0, 190)}…` : product,
    quantity: only ? only.quantity : D(1), unitPrice: only ? only.unitPrice : D(s.total),
    amount: D(s.total).sub(paid), discount: D(s.discount), subsidy: D(0),
  };
}
