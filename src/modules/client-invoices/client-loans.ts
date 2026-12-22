import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { uuidSchema } from "../../shared/validation/index.js";
import { bayCreditOf } from "./bay-credit.js";

/**
 * The Loan Report (old "All Credit Report(s)", dash?tab=alllonsprt): what
 * clients took on credit in a period, per client and site, in four groups —
 * Bay Loan (LubBay products), Service Loan (LubBay services), No Card Loan
 * (fuel with no card, unpaid) and With Card Loan (fuel on an invoiced card
 * type: Postpay, Loyalty). Each row also says how much of it is on a client
 * invoice and how much is not yet. The client statement lists the sales
 * behind it, one client at a time (old "Client uninvoiced statement").
 *
 * Amounts are what the client owes for the sale: fuel less its discount and
 * subsidy, as an invoice bills it; a bay sale's credit — its net less what was
 * paid at the bay. A bay sale with both products and services splits its
 * credit between the two groups in the proportion of their lines.
 */

const day = z.coerce.date().transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`));
export const loansQuerySchema = z.object({
  startDate: day,
  endDate: day,
  siteId: z.string().trim().max(191).optional().transform((v) => v || undefined),
  clientId: uuidSchema.optional(),
}).refine((v) => v.startDate <= v.endDate, { message: "The first day must come before the last", path: ["endDate"] })
  .refine((v) => v.endDate.getTime() - v.startDate.getTime() <= 400 * 86400_000, { message: "Choose at most a year at a time", path: ["startDate"] });
export const statementQuerySchema = z.object({
  clientId: uuidSchema,
  startDate: day,
  endDate: day,
  siteId: z.string().trim().max(191).optional().transform((v) => v || undefined),
  /** Only what is on no invoice yet. */
  notInvoiced: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
}).refine((v) => v.startDate <= v.endDate, { message: "The first day must come before the last", path: ["endDate"] })
  .refine((v) => v.endDate.getTime() - v.startDate.getTime() <= 400 * 86400_000, { message: "Choose at most a year at a time", path: ["startDate"] });

export const LOAN_KINDS = ["bay", "service", "noCard", "card"] as const;
export type LoanKind = (typeof LOAN_KINDS)[number];
const LABEL: Record<LoanKind, string> = { bay: "Bay Loan", service: "Service Loan", noCard: "No Card Loan", card: "With Card Loan" };

const KIGALI = 2 * 3600_000;
const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);
/** A Kigali calendar day range as the UTC instants it runs between. */
const instants = (from: Date, to: Date) => ({ gte: new Date(from.getTime() - KIGALI), lt: new Date(to.getTime() + 86400_000 - KIGALI) });

type Row = { kind: LoanKind; clientId: string; siteId: string; cardType: string | null; count: number; amount: number; invoiced: number };

/** Fuel credit: no card and unpaid, or on an invoiced card type. */
const fuelFilter = (q: { siteId?: string; clientId?: string; from: Date; to: Date }, joins: Prisma.Sql = Prisma.empty) => {
  const at = instants(q.from, q.to);
  return Prisma.sql`
    FROM GeneralTransaction g ${joins}
    LEFT JOIN CardCopy cc ON cc.id = g.cardCopyId
    LEFT JOIN Card c ON c.id = cc.cardId
    LEFT JOIN CardType ct ON ct.id = c.cardTypeId
    LEFT JOIN CardSetting cs ON cs.cardTypeId = ct.id
    WHERE g.status = 'confirmed' AND g.clientId IS NOT NULL AND g.createdAt >= ${at.gte} AND g.createdAt < ${at.lt}
      ${q.siteId ? Prisma.sql`AND g.siteId = ${q.siteId}` : Prisma.empty}
      ${q.clientId ? Prisma.sql`AND g.clientId = ${q.clientId}` : Prisma.empty}
      AND ((g.cardCopyId IS NOT NULL AND cs.invoiced = 1)
        OR (g.cardCopyId IS NULL AND NOT EXISTS (SELECT 1 FROM GeneralTransactionPayment p WHERE p.transactionId = g.id)))`;
};

const baySelect = {
  id: true, saleNo: true, saleDate: true, plate: true, total: true, discount: true, clientId: true, siteId: true, createdAt: true,
  site: { select: { name: true } },
  lines: { select: { total: true, isService: true, item: { select: { name: true } } } },
  payments: { select: { amount: true } },
  invoice: { select: { id: true, invoiceNo: true } },
} satisfies Prisma.LubBaySaleSelect;
type BaySale = Prisma.LubBaySaleGetPayload<{ select: typeof baySelect }>;

/** A bay sale's credit, split into products and services in the proportion of their lines. */
function splitCredit(s: BaySale) {
  const credit = Number(bayCreditOf(s).credit);
  if (credit < 0.01) return null;
  const total = s.lines.reduce((t, l) => t + Number(l.total), 0);
  const services = s.lines.filter((l) => l.isService).reduce((t, l) => t + Number(l.total), 0);
  const service = total > 0 ? round((credit * services) / total) : 0;
  return { bay: round(credit - service), service, credit };
}

export class ClientLoans {
  constructor(private db: PrismaClient) {}

  private baySales(q: { siteId?: string; clientId?: string; from: Date; to: Date }) {
    return this.db.lubBaySale.findMany({
      where: { status: "approved", clientId: q.clientId ?? { not: null }, saleDate: { gte: q.from, lte: q.to }, ...(q.siteId ? { siteId: q.siteId } : {}) },
      select: baySelect, orderBy: [{ saleDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
  }

  async report(query: z.infer<typeof loansQuerySchema>) {
    const q = { siteId: query.siteId, clientId: query.clientId, from: query.startDate, to: query.endDate };
    const rows = new Map<string, Row>();
    const row = (kind: LoanKind, clientId: string, siteId: string, cardType: string | null) => {
      const key = `${kind}|${clientId}|${siteId}|${cardType ?? ""}`;
      return rows.get(key) ?? (rows.set(key, { kind, clientId, siteId, cardType, count: 0, amount: 0, invoiced: 0 }), rows.get(key)!);
    };

    const [fuel, bay] = await Promise.all([
      this.db.$queryRaw<Array<{ clientId: string; siteId: string; card: number; cardType: string | null; n: bigint; due: Prisma.Decimal | null; invoiced: Prisma.Decimal | null }>>`
        SELECT g.clientId, g.siteId, g.cardCopyId IS NOT NULL card, CASE WHEN g.cardCopyId IS NULL THEN NULL ELSE ct.name END cardType, COUNT(*) n,
          SUM(g.amount - g.discountAmount - g.subsidyAmount) due,
          SUM(CASE WHEN g.invoiceId IS NULL THEN 0 ELSE g.amount - g.discountAmount - g.subsidyAmount END) invoiced
        ${fuelFilter(q)}
        GROUP BY g.clientId, g.siteId, card, cardType`,
      this.baySales(q),
    ]);
    for (const f of fuel) {
      const r = row(Number(f.card) ? "card" : "noCard", f.clientId, f.siteId, f.cardType);
      r.count += Number(f.n); r.amount = round(r.amount + Number(f.due ?? 0)); r.invoiced = round(r.invoiced + Number(f.invoiced ?? 0));
    }
    for (const s of bay) {
      const split = splitCredit(s);
      if (!split) continue;
      for (const kind of ["bay", "service"] as const) {
        if (split[kind] < 0.01) continue;
        const r = row(kind, s.clientId!, s.siteId, null);
        r.count += 1; r.amount = round(r.amount + split[kind]);
        if (s.invoice) r.invoiced = round(r.invoiced + split[kind]);
      }
    }

    const list = [...rows.values()];
    const [clients, sites] = await Promise.all([
      this.db.client.findMany({ where: { id: { in: [...new Set(list.map((r) => r.clientId))] } }, select: { id: true, name: true, clientCode: true } }),
      this.db.tblSite.findMany({ where: { id: { in: [...new Set(list.map((r) => r.siteId))] } }, select: { id: true, name: true } }),
    ]);
    const clientOf = new Map(clients.map((c) => [c.id, c])), siteOf = new Map(sites.map((s) => [s.id, s]));
    const name = (r: Row) => (clientOf.get(r.clientId)?.name ?? "").toLowerCase();
    const groups = LOAN_KINDS.map((kind) => {
      const of = list.filter((r) => r.kind === kind)
        .sort((a, b) => name(a).localeCompare(name(b)) || (siteOf.get(a.siteId)?.name ?? "").localeCompare(siteOf.get(b.siteId)?.name ?? ""))
        .map((r) => ({
          client: clientOf.get(r.clientId) ?? { id: r.clientId, name: null, clientCode: "" }, site: siteOf.get(r.siteId) ?? { id: r.siteId, name: "—" },
          cardType: r.cardType, count: r.count, amount: r.amount, invoiced: r.invoiced, notInvoiced: round(r.amount - r.invoiced),
        }));
      const sum = (k: "amount" | "invoiced" | "notInvoiced") => round(of.reduce((t, r) => t + r[k], 0));
      return { kind, label: LABEL[kind], rows: of, subtotal: { count: of.reduce((t, r) => t + r.count, 0), amount: sum("amount"), invoiced: sum("invoiced"), notInvoiced: sum("notInvoiced") } };
    });
    const total = (k: "amount" | "invoiced" | "notInvoiced") => round(groups.reduce((t, g) => t + g.subtotal[k], 0));
    return {
      period: { from: iso(query.startDate), to: iso(query.endDate) },
      groups,
      totals: { amount: total("amount"), invoiced: total("invoiced"), notInvoiced: total("notInvoiced") },
    };
  }

  /** One client's credit sales in a period, each with the invoice it is on (old Client uninvoiced statement). */
  async statement(query: z.infer<typeof statementQuerySchema>) {
    const client = await this.db.client.findUnique({ where: { id: query.clientId }, select: { id: true, name: true, clientCode: true } });
    if (!client) throw new NotFoundError("Client");
    const q = { siteId: query.siteId, clientId: query.clientId, from: query.startDate, to: query.endDate };
    const [fuel, bay] = await Promise.all([
      this.db.$queryRaw<Array<{ id: string; createdAt: Date; site: string; plate: string | null; product: string; quantity: Prisma.Decimal; unitPrice: Prisma.Decimal; due: Prisma.Decimal; card: string | null; cardType: string | null; invoiceId: string | null; invoiceNo: string | null }>>`
        SELECT g.id, g.createdAt, s.name site, g.platNumber plate, it.name product, g.quantity, g.unitPrice,
          g.amount - g.discountAmount - g.subsidyAmount due, CASE WHEN g.cardCopyId IS NULL THEN NULL ELSE COALESCE(c.cardNumber, c.serialNumber) END card,
          CASE WHEN g.cardCopyId IS NULL THEN NULL ELSE ct.name END cardType, g.invoiceId, inv.invoiceNo
        ${fuelFilter(q, Prisma.sql`JOIN TblSite s ON s.id = g.siteId JOIN Item it ON it.id = g.itemId LEFT JOIN ClientInvoice inv ON inv.id = g.invoiceId`)}
        ${query.notInvoiced ? Prisma.sql`AND g.invoiceId IS NULL` : Prisma.empty}
        ORDER BY g.createdAt, g.id
        LIMIT 20001`,
      this.baySales(q),
    ]);
    if (fuel.length > 20000) throw new BusinessError("STATEMENT_TOO_BIG", "More than 20,000 sales in that period: choose a shorter one");
    const lines: Array<{
      kind: LoanKind; id: string; at: string; siteName: string; plate: string | null; product: string; quantity: number | null; unitPrice: number | null;
      amount: number; card: string | null; cardType: string | null; invoice: { id: string; invoiceNo: string } | null;
    }> = fuel.map((f) => ({
      kind: f.cardType !== null || f.card !== null ? "card" : "noCard", id: f.id, at: new Date(f.createdAt).toISOString(), siteName: f.site, plate: f.plate, product: f.product,
      quantity: Number(f.quantity), unitPrice: Number(f.unitPrice), amount: round(Number(f.due)), card: f.card, cardType: f.cardType,
      invoice: f.invoiceId ? { id: f.invoiceId, invoiceNo: f.invoiceNo ?? "" } : null,
    }));
    for (const s of bay) {
      if (query.notInvoiced && s.invoice) continue;
      const split = splitCredit(s);
      if (!split) continue;
      const only = s.lines.length === 1 ? s.lines[0]! : null;
      lines.push({
        kind: split.service >= split.credit - 0.005 ? "service" : "bay", id: s.id, at: s.saleDate.toISOString(), siteName: s.site.name, plate: s.plate,
        product: `${s.saleNo}: ${s.lines.map((l) => l.item.name).join(", ")}`, quantity: null, unitPrice: only ? Number(only.total) : null,
        amount: split.credit, card: null, cardType: null, invoice: s.invoice,
      });
    }
    lines.sort((a, b) => a.at.localeCompare(b.at));
    const sum = (pick: (l: (typeof lines)[number]) => boolean) => round(lines.filter(pick).reduce((t, l) => t + l.amount, 0));
    return {
      client, period: { from: iso(query.startDate), to: iso(query.endDate) }, lines,
      totals: { amount: sum(() => true), invoiced: sum((l) => l.invoice !== null), notInvoiced: sum((l) => l.invoice === null) },
    };
  }
}
