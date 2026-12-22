import { sortedBy } from "../../shared/pagination/sorting.js";
import { creditStanding } from "./credit-standing.js";
import { bayCreditOf, bayCreditSales, bayLineOf } from "./bay-credit.js";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { notify } from "../notices/notices.js";
import { advanceWallet, advancesOf, drawsFor } from "./client-advances.js";
import {
  announceStep, assertSignsStep, decisionsOf, emailStepApprovers, recordDecision, signsStep, stepCount, stepName, stepsSignedBy,
  type ApprovalHandler, type StepCall,
} from "../approvals/approvals.js";

/**
 * Client invoices: what a post-paid client owes for a period.
 *
 * A sale goes on an invoice when it was paid with a card whose type is
 * `invoiced` (Postpay, Loyalty) or, with no card, not paid at all (a credit
 * sale) — and is not on one yet. The sale then carries the invoice's id; a line
 * taken off for correction, or an invoice rejected or cancelled, frees it again.
 * Verify → Approve (General Settings › Approvals). At approval the client's
 * terms date it: due `paymentDays` after it is issued, overdue `overdueDays`
 * after that. Payments (money paid in, or taken from the wallet) settle the
 * oldest first unless told which; what is paid beyond them goes to the wallet,
 * for the next invoice. A line copies the sale's figures: an invoice never
 * changes when a sale or a price does. LubBay sales left on credit go on it
 * too, one line each (bay-credit.ts).
 */

const TYPE = "CLIENT_INVOICE" as const;
const LAST = stepCount(TYPE);
const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const ZERO = D(0);
const text = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => v || null);
const dayOnly = (label: string) => z.coerce.date(label).transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`));
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const money = (n: Prisma.Decimal | number | string) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400_000);
/** A calendar day in Kigali, as the UTC instants it runs between. */
const KIGALI = 2 * 3600_000;
const dayStart = (d: Date) => new Date(d.getTime() - KIGALI);

export const INVOICE_STATES = ["pending", "open", "due", "overdue", "paid", "rejected", "cancelled"] as const;
export type InvoiceState = (typeof INVOICE_STATES)[number];

export const invoiceListSchema = pagedDatesQuerySchema.extend({
  state: z.enum(INVOICE_STATES).optional(),
  clientId: uuidSchema.optional(),
  waiting: z.enum(["mine"]).optional(),
  /** Only approved invoices not fully paid (for a payment to pick from). */
  unpaid: z.enum(["true"]).optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});
export const periodSchema = z.object({
  clientId: uuidSchema,
  periodFrom: dayOnly("Choose the first day"),
  periodTo: dayOnly("Choose the last day"),
}).refine((v) => v.periodFrom <= v.periodTo, { message: "The first day must come before the last", path: ["periodTo"] });
export const invoiceBodySchema = z.object({
  clientId: uuidSchema,
  periodFrom: dayOnly("Choose the first day"),
  periodTo: dayOnly("Choose the last day"),
  issuedOn: dayOnly("Choose the invoice date").optional(),
  /** Sales of the period to leave off (they stay free for a later invoice). */
  leaveOut: z.array(uuidSchema).max(20000).default([]),
  note: text(2000),
}).refine((v) => v.periodFrom <= v.periodTo, { message: "The first day must come before the last", path: ["periodTo"] });
export const signSchema = z.object({ step: z.coerce.number().int().min(1), comment: text(2000) });
export const rejectSchema = z.object({ step: z.coerce.number().int().min(1), comment: z.string().trim().min(1, "Say why it is rejected").max(2000) });
export const lineRejectSchema = z.object({ comment: z.string().trim().min(1, "Say what must be corrected").max(2000) });
export const cancelSchema = z.object({ reason: z.string().trim().min(1, "Say why it is cancelled").max(2000) });
export const termsSchema = z.object({
  creditLimit: z.coerce.number().min(0).max(1e14).nullable().optional().transform((v) => v ?? null),
  paymentDays: z.coerce.number().int().min(0).max(3650).nullable().optional().transform((v) => v ?? null),
  overdueDays: z.coerce.number().int().min(0).max(3650).nullable().optional().transform((v) => v ?? null),
});
export const paymentBodySchema = z.object({
  clientId: uuidSchema,
  source: z.enum(["account", "wallet"]),
  accountId: z.cuid2().optional().nullable().transform((v) => v || null),
  amount: z.coerce.number("Enter the amount").positive("Must be more than zero").max(1e14),
  paidOn: dayOnly("Choose the day it was paid"),
  reference: text(191),
  documentUrl: text(500),
  note: text(2000),
  /** The invoices it pays, in order; empty = the oldest unpaid first. */
  invoiceIds: z.array(uuidSchema).max(500).default([]),
  /**
   * Paid beyond the invoices named: kept as the client's advance (the wallet), or
   * "distribute" — on to the client's other unpaid invoices, oldest first, and only
   * what is left after them to the advance (old Invoice Payment, Overpayment Handling).
   */
  overpay: z.enum(["advance", "distribute"]).default("advance"),
}).superRefine((v, ctx) => {
  if (v.source === "account" && !v.accountId) ctx.addIssue({ code: "custom", path: ["accountId"], message: "Choose the account it was paid into" });
  if (v.source === "account" && !v.reference) ctx.addIssue({ code: "custom", path: ["reference"], message: "Enter the payment reference" });
});
/** Invoice Payment → Use Advance: from the oldest first (FIFO), or from the one payment reference chosen. */
export const useAdvanceSchema = z.object({
  clientId: uuidSchema,
  invoiceId: uuidSchema,
  amount: z.coerce.number("Enter the amount to use").positive("Must be more than zero").max(1e14),
  advanceId: z.string().trim().max(191).optional().nullable().transform((v) => v || null),
});
export const paymentListSchema = pagedDatesQuerySchema.extend({
  clientId: uuidSchema.optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});

const userName = { select: { id: true, firstName: true, lastName: true } } as const;
const invoiceSelect = {
  id: true, invoiceNo: true, periodFrom: true, periodTo: true, issuedOn: true, total: true, discount: true, subsidy: true,
  amountDue: true, paidAmount: true, paidAt: true, dueOn: true, overdueOn: true, status: true, approvalStep: true, decidedAt: true,
  closeReason: true, note: true, createdAt: true,
  client: { select: { id: true, name: true, clientCode: true, paymentDays: true, overdueDays: true, creditLimit: true } },
  creator: userName,
  _count: { select: { lines: { where: { rejected: false } } } },
} satisfies Prisma.ClientInvoiceSelect;
type Row = Prisma.ClientInvoiceGetPayload<{ select: typeof invoiceSelect }>;

/** Where an invoice stands today. */
export function invoiceState(row: { status: string; amountDue: Prisma.Decimal | number; paidAmount: Prisma.Decimal | number; dueOn: Date | null; overdueOn: Date | null }, today = new Date()): InvoiceState {
  if (row.status !== "approved") return row.status as InvoiceState;
  if (D(row.paidAmount).gte(D(row.amountDue))) return "paid";
  const day = iso(new Date(today.getTime() + KIGALI))!;
  if (row.overdueOn && iso(row.overdueOn)! <= day) return "overdue";
  if (row.dueOn && iso(row.dueOn)! <= day) return "due";
  return "open";
}

const present = (row: Row) => ({
  ...row,
  periodFrom: iso(row.periodFrom), periodTo: iso(row.periodTo), issuedOn: iso(row.issuedOn), dueOn: iso(row.dueOn), overdueOn: iso(row.overdueOn),
  total: Number(row.total), discount: Number(row.discount), subsidy: Number(row.subsidy), amountDue: Number(row.amountDue), paidAmount: Number(row.paidAmount),
  balance: Number(D(row.amountDue).sub(row.paidAmount)),
  client: { ...row.client, creditLimit: row.client.creditLimit === null ? null : Number(row.client.creditLimit) },
  lineCount: row._count.lines, _count: undefined,
  state: invoiceState(row),
  waitingStep: row.status === "pending" ? row.approvalStep + 1 : null,
  waitingStepName: row.status === "pending" ? stepName(TYPE, row.approvalStep + 1) : null,
});

/** A sale that may go on an invoice: on an invoiced card, or unpaid with no card. */
export const billable = (clientId: string, from?: Date, to?: Date): Prisma.GeneralTransactionWhereInput => ({
  clientId, status: "confirmed", invoiceId: null,
  ...(from && to ? { createdAt: { gte: dayStart(from), lt: dayStart(addDays(to, 1)) } } : {}),
  OR: [
    { cardCopy: { is: { card: { is: { cardType: { is: { setting: { is: { invoiced: true } } } } } } } } },
    { cardCopyId: null, generalTransactionPayments: { none: {} } },
  ],
});
const saleSelect = {
  id: true, createdAt: true, platNumber: true, quantity: true, unitPrice: true, amount: true, discountAmount: true, subsidyAmount: true, cardCopyId: true,
  item: { select: { name: true } }, site: { select: { name: true } },
  cardCopy: { select: { card: { select: { cardNumber: true, serialNumber: true, cardType: { select: { name: true } } } } } },
} satisfies Prisma.GeneralTransactionSelect;
type Sale = Prisma.GeneralTransactionGetPayload<{ select: typeof saleSelect }>;
const lineOf = (s: Sale) => ({
  kind: (s.cardCopyId ? "card" : "credit") as "card" | "credit",
  transactionId: s.id, saleDate: s.createdAt, siteName: s.site.name.slice(0, 191), plate: s.platNumber?.slice(0, 64) ?? null,
  card: s.cardCopy ? (s.cardCopy.card.cardNumber ?? s.cardCopy.card.serialNumber ?? null)?.slice(0, 64) ?? null : null,
  product: s.item.name.slice(0, 191), quantity: s.quantity, unitPrice: s.unitPrice, amount: s.amount,
  discount: s.discountAmount, subsidy: s.subsidyAmount,
});

export class ClientInvoices {
  constructor(private db: PrismaClient) {}

  // ── Reading ───────────────────────────────────────────────────────────────

  private async where(query: z.infer<typeof invoiceListSchema>, userId: string): Promise<Prisma.ClientInvoiceWhereInput> {
    const term = query.search;
    const today = new Date(`${iso(new Date(Date.now() + KIGALI))}T00:00:00Z`);
    const unpaid: Prisma.ClientInvoiceWhereInput = { status: "approved", paidAt: null };
    const byState: Record<InvoiceState, Prisma.ClientInvoiceWhereInput> = {
      pending: { status: "pending" }, rejected: { status: "rejected" }, cancelled: { status: "cancelled" },
      paid: { status: "approved", paidAt: { not: null } },
      overdue: { ...unpaid, overdueOn: { lte: today } },
      due: { ...unpaid, dueOn: { lte: today }, OR: [{ overdueOn: null }, { overdueOn: { gt: today } }] },
      open: { ...unpaid, OR: [{ dueOn: null }, { dueOn: { gt: today } }] },
    };
    let waiting: Prisma.ClientInvoiceWhereInput = {};
    if (query.waiting === "mine") {
      const steps = (await stepsSignedBy(this.db, userId)).filter((s) => s.type === TYPE).map((s) => s.step - 1);
      waiting = { status: "pending", approvalStep: { in: steps.length ? steps : [-1] } };
    }
    return {
      AND: [
        waiting,
        query.unpaid ? unpaid : {},
        query.state ? byState[query.state] : {},
        query.clientId ? { clientId: query.clientId } : {},
        query.startDate || query.endDate ? { issuedOn: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: query.endDate }) } } : {},
        term ? { OR: [{ invoiceNo: { contains: term } }, { client: { is: { name: { contains: term } } } }, { client: { is: { clientCode: { contains: term } } } }] } : {},
      ],
    };
  }

  async list(query: z.infer<typeof invoiceListSchema>, userId: string) {
    const where = await this.where(query, userId);
    const [rows, total, sums, mine] = await Promise.all([
      this.db.clientInvoice.findMany({ ...paginationArgs(query), where, select: invoiceSelect, orderBy: sortedBy("ClientInvoice", query, [{ issuedOn: "desc" }, { createdAt: "desc" }, { id: "asc" }])}),
      this.db.clientInvoice.count({ where }),
      this.db.clientInvoice.aggregate({ where, _sum: { amountDue: true, paidAmount: true } }),
      this.waitingForMe(userId),
    ]);
    return {
      ...paginatedData(rows.map(present), total, query),
      totals: { invoiced: Number(sums._sum.amountDue ?? 0), paid: Number(sums._sum.paidAmount ?? 0) },
      waitingForMe: mine,
    };
  }

  private async waitingForMe(userId: string) {
    const steps = (await stepsSignedBy(this.db, userId)).filter((s) => s.type === TYPE).map((s) => s.step - 1);
    return steps.length ? this.db.clientInvoice.count({ where: { status: "pending", approvalStep: { in: steps } } }) : 0;
  }

  async find(id: string) {
    const row = await this.db.clientInvoice.findUnique({ where: { id }, select: invoiceSelect });
    if (!row) throw new NotFoundError("Invoice");
    const [lines, allocations, decisions] = await Promise.all([
      this.db.clientInvoiceLine.findMany({
        where: { invoiceId: id }, orderBy: [{ rejected: "asc" }, { saleDate: "asc" }, { id: "asc" }],
        select: { id: true, kind: true, transactionId: true, oldServiceId: true, baySaleId: true, saleDate: true, siteName: true, plate: true, card: true, product: true,
          quantity: true, unitPrice: true, amount: true, discount: true, subsidy: true, rejected: true, rejectComment: true, rejectedAt: true, rejecter: userName },
      }),
      this.db.clientInvoiceAllocation.findMany({
        where: { invoiceId: id }, orderBy: { createdAt: "asc" },
        select: { id: true, amount: true, createdAt: true, payment: { select: { id: true, paymentNo: true, source: true, paidOn: true, reference: true, account: { select: { name: true } } } } },
      }),
      decisionsOf(this.db, TYPE, id),
    ]);
    return {
      ...present(row),
      lines: lines.map((l) => ({ ...l, quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), amount: Number(l.amount), discount: Number(l.discount), subsidy: Number(l.subsidy) })),
      payments: allocations.map((a) => ({ ...a, amount: Number(a.amount), payment: { ...a.payment, paidOn: iso(a.payment.paidOn) } })),
      decisions,
    };
  }

  /** Clients to pick from, with their terms, what they owe and what the wallet holds; and the accounts money is paid into. */
  async clients(search?: string) {
    const term = search?.trim();
    const rows = await this.db.client.findMany({
      where: term ? { OR: [{ name: { contains: term } }, { clientCode: { contains: term } }, { phone: { contains: term } }] } : {},
      orderBy: { name: "asc" }, take: term ? 30 : 5000,
      select: { id: true, name: true, clientCode: true, creditLimit: true, paymentDays: true, overdueDays: true },
    });
    const accounts = await this.db.companyAccount.findMany({ where: { status: "active" }, orderBy: { name: "asc" }, select: { id: true, name: true, code: true } });
    return { clients: rows.map((c) => ({ ...c, creditLimit: c.creditLimit === null ? null : Number(c.creditLimit) })), accounts };
  }

  /** A client's account: invoiced, paid, still owed, by state; what is not invoiced yet; the wallet. */
  async account(clientId: string) {
    const client = await this.db.client.findUnique({ where: { id: clientId }, select: { id: true, name: true, clientCode: true, creditLimit: true, paymentDays: true, overdueDays: true, termsSetAt: true } });
    if (!client) throw new NotFoundError("Client");
    const invoices = await this.db.clientInvoice.findMany({
      where: { clientId, status: "approved", paidAt: null }, select: { amountDue: true, paidAmount: true, dueOn: true, overdueOn: true, status: true },
    });
    const owed: Record<"open" | "due" | "overdue", number> = { open: 0, due: 0, overdue: 0 };
    for (const i of invoices) {
      const s = invoiceState(i);
      if (s === "open" || s === "due" || s === "overdue") owed[s] += Number(D(i.amountDue).sub(i.paidAmount));
    }
    const [uninvoiced, bay, wallet, pending] = await Promise.all([
      this.db.generalTransaction.aggregate({ where: billable(clientId), _sum: { amount: true }, _count: true }),
      bayCreditSales(this.db, clientId),
      this.db.clientWallet.findFirst({ where: { clientId, status: "active" }, orderBy: { createdAt: "asc" }, select: { id: true, amount: true } }),
      this.db.clientInvoice.aggregate({ where: { clientId, status: "pending" }, _sum: { amountDue: true }, _count: true }),
    ]);
    return {
      client: { ...client, creditLimit: client.creditLimit === null ? null : Number(client.creditLimit) },
      owed: { ...owed, total: owed.open + owed.due + owed.overdue },
      waitingApproval: { count: pending._count, amount: Number(pending._sum.amountDue ?? 0) },
      notInvoiced: {
        count: uninvoiced._count + bay.length,
        amount: Number(uninvoiced._sum.amount ?? 0) + bay.reduce((t, s) => t + Number(bayCreditOf(s).credit), 0),
        /** Of which LubBay credit (products and services). */
        bay: { count: bay.length, amount: bay.reduce((t, s) => t + Number(bayCreditOf(s).credit), 0) },
      },
      wallet: wallet ? Number(wallet.amount) : null,
      /** Whether its Postpay/Loyalty cards may buy now, and why not. */
      credit: await creditStanding(this.db, clientId),
    };
  }

  /** The sales a new invoice for this client and period would take. */
  async preview(input: z.infer<typeof periodSchema>) {
    const sales = await this.db.generalTransaction.findMany({
      where: billable(input.clientId, input.periodFrom, input.periodTo), select: saleSelect, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 20001,
    });
    if (sales.length > 20000) throw new BusinessError("INVOICE_TOO_BIG", "More than 20,000 sales in that period: choose a shorter one");
    const bay = await bayCreditSales(this.db, input.clientId, input.periodFrom, input.periodTo);
    const lines = [...sales.map((s) => ({ ...lineOf(s), baySaleId: null as string | null })), ...bay.map(bayLineOf)]
      .sort((a, b) => a.saleDate.getTime() - b.saleDate.getTime())
      .map((l) => ({ ...l, saleDate: l.saleDate.toISOString(), quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), amount: Number(l.amount), discount: Number(l.discount), subsidy: Number(l.subsidy) }));
    const sum = (k: "amount" | "discount" | "subsidy") => lines.reduce((t, l) => t + l[k], 0);
    return { lines, total: sum("amount"), discount: sum("discount"), subsidy: sum("subsidy"), amountDue: sum("amount") - sum("discount") - sum("subsidy") };
  }

  // ── Making one ───────────────────────────────────────────────────────────

  async create(input: z.infer<typeof invoiceBodySchema>, userId: string) {
    let call: StepCall | null = null;
    const made = await this.db.$transaction(async (tx) => {
      const client = await tx.client.findUnique({ where: { id: input.clientId }, select: { id: true, name: true } });
      if (!client) throw new NotFoundError("Client");
      const leave = new Set(input.leaveOut);
      const sales = (await tx.generalTransaction.findMany({
        where: billable(input.clientId, input.periodFrom, input.periodTo), select: saleSelect, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })).filter((s) => !leave.has(s.id));
      const bay = (await bayCreditSales(tx, input.clientId, input.periodFrom, input.periodTo)).filter((s) => !leave.has(s.id));
      if (!sales.length && !bay.length) throw new BusinessError("INVOICE_EMPTY", "Nothing to invoice for this client in that period");
      const lines = [...sales.map((s) => ({ ...lineOf(s), baySaleId: null as string | null })), ...bay.map(bayLineOf)].sort((a, b) => a.saleDate.getTime() - b.saleDate.getTime());
      const sum = (k: "amount" | "discount" | "subsidy") => lines.reduce((t, l) => t.add(l[k]), ZERO);
      const invoiceNo = await nextDocumentNumber(tx, { name: "client-invoice", period: currentPeriod(), prefix: "INV" });
      const invoice = await tx.clientInvoice.create({
        data: {
          invoiceNo, clientId: input.clientId, periodFrom: input.periodFrom, periodTo: input.periodTo, issuedOn: input.issuedOn ?? input.periodTo,
          total: sum("amount"), discount: sum("discount"), subsidy: sum("subsidy"), amountDue: sum("amount").sub(sum("discount")).sub(sum("subsidy")), note: input.note, createdBy: userId,
        },
        select: { id: true, invoiceNo: true },
      });
      // Claim the sales: one that went on another invoice meanwhile fails the whole thing.
      for (let i = 0; i < sales.length; i += 1000) {
        const ids = sales.slice(i, i + 1000).map((s) => s.id);
        const claimed = await tx.generalTransaction.updateMany({ where: { id: { in: ids }, invoiceId: null }, data: { invoiceId: invoice.id } });
        if (claimed.count !== ids.length) throw new BusinessError("INVOICE_MOVED", "Some of these sales went on another invoice a moment ago: start again");
      }
      for (let i = 0; i < bay.length; i += 1000) {
        const ids = bay.slice(i, i + 1000).map((s) => s.id);
        const claimed = await tx.lubBaySale.updateMany({ where: { id: { in: ids }, invoiceId: null, status: "approved" }, data: { invoiceId: invoice.id } });
        if (claimed.count !== ids.length) throw new BusinessError("INVOICE_MOVED", "Some of these bay sales went on another invoice or were cancelled a moment ago: start again");
      }
      for (let i = 0; i < lines.length; i += 2000) {
        await tx.clientInvoiceLine.createMany({ data: lines.slice(i, i + 2000).map((l) => ({ ...l, invoiceId: invoice.id })) });
      }
      call = await announceStep(tx, {
        type: TYPE, documentId: invoice.id, step: 1, createdBy: userId, link: `/client-invoices?open=${invoice.id}`,
        title: `Invoice ${invoice.invoiceNo} waits for you`,
        description: `${money(sum("amount").sub(sum("discount")).sub(sum("subsidy")))} for ${client.name ?? "a client"}, ${iso(input.periodFrom)} to ${iso(input.periodTo)}`,
      });
      return invoice;
    }, { timeout: 120_000 });
    void emailStepApprovers(this.db, call);
    return this.find(made.id);
  }

  // ── Deciding ─────────────────────────────────────────────────────────────

  async sign(id: string, step: number, userId: string, comment: string | null, viaEmail = false) {
    await assertSignsStep(this.db, userId, TYPE, step);
    let call: StepCall | null = null;
    await this.db.$transaction(async (tx) => {
      const current = await tx.clientInvoice.findUnique({ where: { id }, select: { ...invoiceSelect, clientId: true } });
      if (!current) throw new NotFoundError("Invoice");
      this.waitsFor(current, step);
      if (current._count.lines === 0) throw new BusinessError("INVOICE_EMPTY", "Every line was taken off: reject or cancel it instead");
      const claimed = await tx.clientInvoice.updateMany({ where: { id, status: "pending", approvalStep: step - 1 }, data: { approvalStep: step } });
      if (claimed.count !== 1) throw new BusinessError("INVOICE_MOVED", "Someone acted on it a moment ago: open it again");
      await recordDecision(tx, { type: TYPE, documentId: id, step, userId, decision: "approved", comment, viaEmail });
      const what = `${money(current.amountDue)} for ${current.client.name ?? "a client"}`;
      if (step < LAST) {
        call = await announceStep(tx, {
          type: TYPE, documentId: id, step: step + 1, createdBy: userId, link: `/client-invoices?open=${id}`,
          title: `Invoice ${current.invoiceNo} waits for you`, description: what,
        });
        return;
      }
      // Approved: dated from the client's terms as they stand now.
      const dueOn = current.client.paymentDays !== null ? addDays(current.issuedOn, current.client.paymentDays) : null;
      const overdueOn = dueOn && current.client.overdueDays !== null ? addDays(dueOn, current.client.overdueDays) : null;
      await tx.clientInvoice.update({ where: { id }, data: { status: "approved", decidedAt: new Date(), dueOn, overdueOn } });
      await notify(tx, {
        type: TYPE, title: `Invoice ${current.invoiceNo} approved`, link: `/client-invoices?open=${id}`, createdBy: userId, userIds: [current.creator.id],
        description: `${what}${dueOn ? `, due ${iso(dueOn)}` : ""}.`,
      });
    });
    void emailStepApprovers(this.db, call);
    return this.find(id);
  }

  /** Rejected whole: every sale on it is free again. */
  async reject(id: string, step: number, userId: string, comment: string, viaEmail = false) {
    await assertSignsStep(this.db, userId, TYPE, step);
    await this.db.$transaction(async (tx) => {
      const current = await tx.clientInvoice.findUnique({ where: { id }, select: invoiceSelect });
      if (!current) throw new NotFoundError("Invoice");
      this.waitsFor(current, step);
      const claimed = await tx.clientInvoice.updateMany({
        where: { id, status: "pending", approvalStep: step - 1 }, data: { status: "rejected", decidedAt: new Date(), closeReason: comment },
      });
      if (claimed.count !== 1) throw new BusinessError("INVOICE_MOVED", "Someone acted on it a moment ago: open it again");
      await tx.generalTransaction.updateMany({ where: { invoiceId: id }, data: { invoiceId: null } });
      await tx.lubBaySale.updateMany({ where: { invoiceId: id }, data: { invoiceId: null } });
      await recordDecision(tx, { type: TYPE, documentId: id, step, userId, decision: "rejected", comment, viaEmail });
      await notify(tx, {
        type: TYPE, title: `Invoice ${current.invoiceNo} rejected`, link: `/client-invoices?open=${id}`, createdBy: userId, userIds: [current.creator.id],
        description: `${stepName(TYPE, step)}: ${comment}`,
      });
    });
    return this.find(id);
  }

  /** One line taken off for correction, by whoever signs the step it waits for. Its sale is free again. */
  async rejectLine(id: string, lineId: string, userId: string, comment: string) {
    const current = await this.db.clientInvoice.findUnique({ where: { id }, select: { status: true, approvalStep: true } });
    if (!current) throw new NotFoundError("Invoice");
    if (current.status !== "pending") throw new BusinessError("INVOICE_CLOSED", `This invoice is ${current.status}: its lines can no longer change`);
    if (!(await signsStep(this.db, userId, TYPE, current.approvalStep + 1))) {
      throw forbidden(`Only whoever signs "${stepName(TYPE, current.approvalStep + 1)}" may take a line off`);
    }
    await this.db.$transaction(async (tx) => {
      const line = await tx.clientInvoiceLine.findFirst({ where: { id: lineId, invoiceId: id }, select: { rejected: true, transactionId: true, baySaleId: true, amount: true, discount: true, subsidy: true } });
      if (!line) throw new NotFoundError("Invoice line");
      if (line.rejected) throw new BusinessError("LINE_REJECTED", "This line is already off the invoice");
      const moved = await tx.clientInvoice.updateMany({
        where: { id, status: "pending", approvalStep: current.approvalStep },
        data: { total: { decrement: line.amount }, discount: { decrement: line.discount }, subsidy: { decrement: line.subsidy }, amountDue: { decrement: D(line.amount).sub(line.discount).sub(line.subsidy) } },
      });
      if (moved.count !== 1) throw new BusinessError("INVOICE_MOVED", "Someone acted on it a moment ago: open it again");
      await tx.clientInvoiceLine.update({ where: { id: lineId }, data: { rejected: true, rejectComment: comment, rejectedBy: userId, rejectedAt: new Date() } });
      if (line.transactionId) await tx.generalTransaction.updateMany({ where: { id: line.transactionId, invoiceId: id }, data: { invoiceId: null } });
      if (line.baySaleId) await tx.lubBaySale.updateMany({ where: { id: line.baySaleId, invoiceId: id }, data: { invoiceId: null } });
    });
    return this.find(id);
  }

  /** Withdrawn while pending, by whoever made it or a manager. Its sales are free again. */
  async cancel(id: string, reason: string, actor: { userId: string; manages: boolean }) {
    const current = await this.db.clientInvoice.findUnique({ where: { id }, select: { status: true, createdBy: true } });
    if (!current) throw new NotFoundError("Invoice");
    if (current.status !== "pending") throw new BusinessError("INVOICE_CLOSED", `A ${current.status} invoice cannot be cancelled`);
    if (current.createdBy !== actor.userId && !actor.manages) throw forbidden("Only whoever made it can cancel it");
    await this.db.$transaction(async (tx) => {
      const done = await tx.clientInvoice.updateMany({ where: { id, status: "pending" }, data: { status: "cancelled", decidedAt: new Date(), closeReason: reason } });
      if (done.count !== 1) throw new BusinessError("INVOICE_MOVED", "It was decided a moment ago: open it again");
      await tx.generalTransaction.updateMany({ where: { invoiceId: id }, data: { invoiceId: null } });
      await tx.lubBaySale.updateMany({ where: { invoiceId: id }, data: { invoiceId: null } });
    });
    return this.find(id);
  }

  private waitsFor(current: { status: string; approvalStep: number }, step: number) {
    if (current.status !== "pending") throw new BusinessError("INVOICE_CLOSED", `This invoice is ${current.status}`);
    if (current.approvalStep + 1 !== step) {
      throw new BusinessError("INVOICE_STEP", `It waits for "${stepName(TYPE, current.approvalStep + 1)}", not "${stepName(TYPE, step)}"`);
    }
  }

  // ── Terms ────────────────────────────────────────────────────────────────

  /** A client's Postpay terms. Invoices already approved keep their dates. */
  async setTerms(clientId: string, input: z.infer<typeof termsSchema>) {
    const found = await this.db.client.findUnique({ where: { id: clientId }, select: { id: true } });
    if (!found) throw new NotFoundError("Client");
    await this.db.client.update({
      where: { id: clientId },
      data: { creditLimit: input.creditLimit === null ? null : D(input.creditLimit), paymentDays: input.paymentDays, overdueDays: input.overdueDays, termsSetAt: new Date() },
    });
    return this.account(clientId);
  }

  // ── Payments ─────────────────────────────────────────────────────────────

  async payments(query: z.infer<typeof paymentListSchema>) {
    const term = query.search;
    const where: Prisma.ClientInvoicePaymentWhereInput = {
      ...(query.clientId ? { clientId: query.clientId } : {}),
      ...(query.startDate || query.endDate ? { paidOn: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: query.endDate }) } } : {}),
      ...(term ? { OR: [{ paymentNo: { contains: term } }, { reference: { contains: term } }, { client: { is: { name: { contains: term } } } }] } : {}),
    };
    const [rows, total, sums] = await Promise.all([
      this.db.clientInvoicePayment.findMany({
        ...paginationArgs(query), where, orderBy: sortedBy("ClientInvoicePayment", query, [{ paidOn: "desc" }, { createdAt: "desc" }, { id: "asc" }]),
        select: {
          id: true, paymentNo: true, source: true, amount: true, toWallet: true, paidOn: true, reference: true, documentUrl: true, note: true, createdAt: true,
          client: { select: { id: true, name: true, clientCode: true } }, account: { select: { id: true, name: true } }, creator: userName,
          allocations: { select: { amount: true, invoice: { select: { id: true, invoiceNo: true } } } },
        },
      }),
      this.db.clientInvoicePayment.count({ where }),
      this.db.clientInvoicePayment.aggregate({ where, _sum: { amount: true, toWallet: true } }),
    ]);
    return {
      ...paginatedData(rows.map((r) => ({
        ...r, amount: Number(r.amount), toWallet: Number(r.toWallet), paidOn: iso(r.paidOn),
        allocations: r.allocations.map((a) => ({ ...a, amount: Number(a.amount) })),
      })), total, query),
      totals: { amount: Number(sums._sum.amount ?? 0), toWallet: Number(sums._sum.toWallet ?? 0) },
    };
  }

  /**
   * Records what a client paid and settles their approved invoices with it —
   * those named, in that order, else the oldest unpaid first. Paid in beyond
   * them goes to the wallet. Taken from the wallet, it may not be more than
   * the wallet holds, nor more than the invoices need.
   */
  async pay(input: z.infer<typeof paymentBodySchema>, userId: string, opts: { advanceOfId?: string | null } = {}) {
    if (input.paidOn > new Date()) throw new BusinessError("PAYMENT_FUTURE", "It cannot have been paid in the future");
    const id = await this.db.$transaction(async (tx) => {
      const client = await tx.client.findUnique({ where: { id: input.clientId }, select: { id: true, name: true } });
      if (!client) throw new NotFoundError("Client");
      if (input.source === "account" && !(await tx.companyAccount.findFirst({ where: { id: input.accountId!, status: "active" }, select: { id: true } }))) {
        throw new NotFoundError("Active company account");
      }
      const open = await tx.clientInvoice.findMany({
        where: { clientId: input.clientId, status: "approved", paidAt: null, ...(input.invoiceIds.length && input.overpay !== "distribute" ? { id: { in: input.invoiceIds } } : {}) },
        select: { id: true, invoiceNo: true, amountDue: true, paidAmount: true, issuedOn: true }, orderBy: [{ issuedOn: "asc" }, { createdAt: "asc" }],
      });
      const named = input.invoiceIds.map((i) => open.find((o) => o.id === i));
      if (named.some((o) => !o)) {
        throw new BusinessError("PAYMENT_INVOICES", "Some of the chosen invoices are not this client's approved unpaid invoices");
      }
      const order = input.invoiceIds.length
        ? [...named.map((o) => o!), ...(input.overpay === "distribute" ? open.filter((o) => !input.invoiceIds.includes(o.id)) : [])]
        : open;
      let left = D(input.amount);
      const allocations: Array<{ invoiceId: string; amount: Prisma.Decimal; settles: boolean }> = [];
      for (const inv of order) {
        if (left.lte(0)) break;
        const owed = D(inv.amountDue).sub(inv.paidAmount);
        if (owed.lte(0)) continue;
        const take = Prisma.Decimal.min(owed, left);
        allocations.push({ invoiceId: inv.id, amount: take, settles: take.eq(owed) });
        left = left.sub(take);
      }
      let wallet = await advanceWallet(tx, input.clientId);
      if (input.source === "wallet") {
        if (!wallet) throw new BusinessError("PAYMENT_NO_WALLET", "This client has no active wallet");
        if (opts.advanceOfId !== undefined && !drawsFor(await advancesOf(tx, wallet.id), D(input.amount), opts.advanceOfId)) {
          throw new BusinessError("ADVANCE_SHORT", opts.advanceOfId ? "That payment reference does not hold so much: choose a smaller amount" : "The advance does not hold so much");
        }
        if (left.gt(0)) throw new BusinessError("PAYMENT_TOO_MUCH", `The invoices need only ${money(D(input.amount).sub(left))} — take no more from the wallet than that`);
        if (D(wallet.amount).lt(input.amount)) throw new BusinessError("PAYMENT_WALLET_SHORT", `The wallet holds only ${money(wallet.amount)}`);
      }
      // What is paid beyond the invoices is the client's advance, kept on the wallet: open one if they have none.
      if (left.gt(0) && !wallet) wallet = await tx.clientWallet.create({ data: { clientId: input.clientId, createdAtBy: userId }, select: { id: true, amount: true } });
      const paymentNo = await nextDocumentNumber(tx, { name: "client-invoice-payment", period: currentPeriod(), prefix: "IPAY" });
      let walletTransactionId: string | null = null;
      if (input.source === "wallet") {
        const moved = await tx.clientWallet.updateMany({ where: { id: wallet!.id, amount: { gte: D(input.amount) } }, data: { amount: { decrement: D(input.amount) } } });
        if (moved.count !== 1) throw new BusinessError("PAYMENT_WALLET_SHORT", "The wallet changed a moment ago: try again");
        walletTransactionId = (await tx.walletTransaction.create({
          data: { clientWalletId: wallet!.id, type: "PAYMENT", direction: "OUT", amount: D(input.amount), referenceId: paymentNo, advanceOfId: opts.advanceOfId ?? null },
          select: { id: true },
        })).id;
      } else if (left.gt(0)) {
        await tx.clientWallet.update({ where: { id: wallet!.id }, data: { amount: { increment: left } } });
        walletTransactionId = (await tx.walletTransaction.create({
          data: { clientWalletId: wallet!.id, type: "DEPOSIT", direction: "IN", amount: left, accountId: input.accountId, referenceId: paymentNo, supportingDocUrl: input.documentUrl },
          select: { id: true },
        })).id;
      }
      const payment = await tx.clientInvoicePayment.create({
        data: {
          paymentNo, clientId: input.clientId, source: input.source, accountId: input.source === "account" ? input.accountId : null,
          amount: D(input.amount), toWallet: input.source === "account" ? left : ZERO, paidOn: input.paidOn, reference: input.reference,
          documentUrl: input.documentUrl, note: input.note, walletTransactionId, createdBy: userId,
          allocations: { create: allocations.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount })) },
        },
        select: { id: true },
      });
      for (const a of allocations) {
        await tx.clientInvoice.update({ where: { id: a.invoiceId }, data: { paidAmount: { increment: a.amount }, ...(a.settles ? { paidAt: new Date() } : {}) } });
      }
      return payment.id;
    });
    return this.payment(id);
  }

  /**
   * The Invoice Payment page (old dash?tab=newpytinvo): the client's approved
   * invoices with something left to pay, oldest first, and their advance by
   * payment reference.
   */
  async desk(clientId: string) {
    const client = await this.db.client.findUnique({ where: { id: clientId }, select: { id: true, name: true, clientCode: true } });
    if (!client) throw new NotFoundError("Client");
    const rows = await this.db.clientInvoice.findMany({
      where: { clientId, status: "approved", paidAt: null },
      orderBy: [{ issuedOn: "asc" }, { createdAt: "asc" }],
      select: { id: true, invoiceNo: true, issuedOn: true, periodFrom: true, periodTo: true, total: true, discount: true, subsidy: true, amountDue: true, paidAmount: true },
    });
    const wallet = await advanceWallet(this.db, clientId);
    const advances = wallet ? (await advancesOf(this.db, wallet.id)).filter((a) => a.remaining.gt(0)) : [];
    return {
      client,
      invoices: rows.filter((r) => D(r.amountDue).gt(r.paidAmount)).map((r) => ({
        id: r.id, invoiceNo: r.invoiceNo, issuedOn: iso(r.issuedOn), periodFrom: iso(r.periodFrom), periodTo: iso(r.periodTo), gross: Number(r.total), discount: Number(D(r.discount).add(r.subsidy)),
        net: Number(r.amountDue), paid: Number(r.paidAmount), remaining: Number(D(r.amountDue).sub(r.paidAmount)),
      })),
      advance: {
        total: Number(advances.reduce((t, a) => t.add(a.remaining), ZERO)),
        wallet: wallet ? Number(wallet.amount) : null,
        references: advances.map((a) => ({
          id: a.id, reference: a.reference, sourceInvoiceNo: a.sourceInvoiceNo, receivedAt: a.receivedAt.toISOString(),
          original: Number(a.original), used: Number(a.used), remaining: Number(a.remaining),
        })),
      },
    };
  }

  /** Invoice Payment → Pay: money paid in for one invoice; the reference must be new. */
  async payInvoice(input: z.infer<typeof paymentBodySchema>, userId: string) {
    if (!input.documentUrl) throw new BusinessError("PAYMENT_DOCUMENT", "Attach the supporting document");
    if (input.invoiceIds.length !== 1) throw new BusinessError("PAYMENT_INVOICES", "Choose the invoice it pays");
    const used = await this.db.clientInvoicePayment.findFirst({ where: { source: "account", reference: input.reference }, select: { paymentNo: true } });
    if (used) throw new BusinessError("PAYMENT_REFERENCE_USED", `The payment reference ${input.reference} is already on payment ${used.paymentNo}: enter a unique one`);
    return this.pay({ ...input, source: "account" }, userId);
  }

  /** Invoice Payment → Use Advance: pays one invoice from the client's advance. */
  async useAdvance(input: z.infer<typeof useAdvanceSchema>, userId: string) {
    const wallet = await advanceWallet(this.db, input.clientId);
    if (!wallet) throw new BusinessError("ADVANCE_NONE", "This client has no advance balance");
    const advances = await advancesOf(this.db, wallet.id);
    if (input.advanceId && !advances.some((a) => a.id === input.advanceId && a.remaining.gt(0))) {
      throw new BusinessError("ADVANCE_UNKNOWN", "That payment reference has nothing left: choose another");
    }
    const draws = drawsFor(advances, D(input.amount), input.advanceId);
    if (!draws) {
      const holds = input.advanceId ? advances.find((a) => a.id === input.advanceId)!.remaining : advances.reduce((t, a) => t.add(a.remaining), ZERO);
      throw new BusinessError("ADVANCE_SHORT", `${input.advanceId ? "That payment reference" : "The advance"} holds only ${money(holds)}`);
    }
    const refs = [...new Set(draws.map((d) => d.advance.reference))].join(", ");
    return this.pay({
      clientId: input.clientId, source: "wallet", accountId: null, amount: input.amount, paidOn: new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`),
      reference: refs.slice(0, 191), documentUrl: null, note: `Paid using advance (${input.advanceId ? "from" : "FIFO from"}: ${refs})`.slice(0, 2000),
      invoiceIds: [input.invoiceId], overpay: "advance",
    }, userId, { advanceOfId: input.advanceId });
  }

  async payment(id: string) {
    const row = await this.db.clientInvoicePayment.findUnique({
      where: { id },
      select: {
        id: true, paymentNo: true, source: true, amount: true, toWallet: true, paidOn: true, reference: true, documentUrl: true, note: true, createdAt: true,
        client: { select: { id: true, name: true, clientCode: true } }, account: { select: { id: true, name: true } }, creator: userName,
        allocations: { select: { amount: true, invoice: { select: { id: true, invoiceNo: true, amountDue: true, paidAmount: true } } } },
      },
    });
    if (!row) throw new NotFoundError("Payment");
    return {
      ...row, amount: Number(row.amount), toWallet: Number(row.toWallet), paidOn: iso(row.paidOn),
      allocations: row.allocations.map((a) => ({ amount: Number(a.amount), invoice: { ...a.invoice, amountDue: Number(a.invoice.amountDue), paidAmount: Number(a.invoice.paidAmount) } })),
    };
  }

  /** For the emailed links. */
  handler(): ApprovalHandler {
    return {
      describe: async (documentId) => {
        const row = await this.db.clientInvoice.findUnique({ where: { id: documentId }, select: invoiceSelect });
        if (!row) return null;
        const t = present(row);
        return {
          title: `Invoice ${t.invoiceNo}`, link: `/client-invoices?open=${t.id}`, waitingStep: t.waitingStep,
          facts: [
            ["Client", t.client.name ?? t.client.clientCode], ["Period", `${t.periodFrom} to ${t.periodTo}`],
            ["Sales", String(t.lineCount)], ["Total", money(t.total)], ["To pay", money(t.amountDue)], ["Made by", `${t.creator.firstName} ${t.creator.lastName}`],
            ...(t.note ? [["Note", t.note] as [string, string]] : []),
          ],
        };
      },
      decide: (documentId, step, userId, decision, comment, viaEmail) =>
        decision === "approved" ? this.sign(documentId, step, userId, comment, viaEmail) : this.reject(documentId, step, userId, comment ?? "", viaEmail),
    };
  }
}
