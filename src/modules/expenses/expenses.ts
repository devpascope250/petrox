import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { paginatedData, paginationArgs, orderByOf, sortQuerySchema } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import {
  announceStep, assertSignsStep, decisionsOf, emailStepApprovers, recordDecision, stepCount, stepName, stepsSignedBy,
  type ApprovalHandler, type StepCall,
} from "../approvals/approvals.js";
import { notify } from "../notices/notices.js";

/**
 * Station expenses, as the old system kept them (tbl_site_expenses):
 *
 * - a station records what it spent — an item of a category, the amount, the
 *   day, who was paid (name, TIN), the receipt;
 * - Verify → Approve, by the approvers named for each step (Approvals page,
 *   "Station expenses"); a rejection at either step ends it;
 * - once approved, finance records the payment(s): method, reference, receipt.
 *   Fully paid → `paid`.
 *
 * Limits: an item's limit at a station counts per calendar month; a station's
 * budget counts over its own dates. Going over does not stop the station — the
 * expense carries `overNote`, and Approve needs `confirmOver`.
 */

const TYPE = "EXPENSE" as const;
const LAST = stepCount(TYPE);
const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const money = (v: Prisma.Decimal | number | string) => `${Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 })} RWF`;
const day = (s: string | Date) => new Date(`${typeof s === "string" ? s.slice(0, 10) : iso(s)}T00:00:00Z`);
const COUNTED = ["pending", "approved", "paid"] as const;

// ── Inputs ─────────────────────────────────────────────────────────────────

const amountSchema = z.coerce.number().positive("Amount must be more than 0").max(1e13);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "A date, YYYY-MM-DD").transform((v) => v.slice(0, 10));
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);

export const categorySchema = z.object({ name: z.string().trim().min(2).max(191), status: z.enum(["active", "inactive"]).default("active") });
export const itemSchema = z.object({
  categoryId: uuidSchema, name: z.string().trim().min(2).max(191), description: text(2000),
  siteAllowed: z.coerce.boolean().default(false), inReport: z.coerce.boolean().default(false), status: z.enum(["active", "inactive"]).default("active"),
});
export const limitSchema = z.object({ siteId: uuidSchema, itemId: uuidSchema, amount: amountSchema, status: z.enum(["active", "inactive"]).default("active") });
export const budgetSchema = z.object({
  siteId: uuidSchema, amount: amountSchema, period: z.enum(["monthly", "quarterly", "yearly", "custom"]).default("monthly"),
  startDate: dateSchema, endDate: dateSchema, description: text(2000), status: z.enum(["active", "inactive"]).default("active"),
}).refine((b) => b.endDate >= b.startDate, { path: ["endDate"], message: "The end comes after the start" });

export const expenseListSchema = pagedDatesQuerySchema.merge(sortQuerySchema).extend({
  siteId: uuidSchema.optional(), categoryId: uuidSchema.optional(), itemId: uuidSchema.optional(),
  status: z.enum(["pending", "approved", "rejected", "paid", "cancelled"]).optional(),
  waiting: z.enum(["mine"]).optional(), search: z.string().trim().max(100).optional(),
});
export const expenseBodySchema = z.object({
  siteId: uuidSchema, itemId: uuidSchema, amount: amountSchema, expenseDate: dateSchema,
  description: text(4000), beneficiaryName: text(191), beneficiaryTin: text(64), shiftId: uuidSchema.nullish(), documentUrl: text(512),
});
export const signSchema = z.object({ step: z.coerce.number().int().min(1).max(LAST), comment: text(2000), confirmOver: z.coerce.boolean().default(false) });
export const rejectSchema = z.object({ step: z.coerce.number().int().min(1).max(LAST), comment: z.string().trim().min(3).max(2000) });
export const cancelSchema = z.object({ reason: z.string().trim().min(3).max(2000) });
export const paymentSchema = z.object({
  paidOn: dateSchema, amount: amountSchema, method: z.string().trim().min(2).max(64), reference: text(191), note: text(2000),
  remainingReason: text(2000), receiptUrl: text(512),
});

// ── Presenting ─────────────────────────────────────────────────────────────

const person = { select: { id: true, firstName: true, lastName: true } } as const;
const expenseSelect = {
  id: true, expenseNo: true, description: true, amount: true, expenseDate: true, beneficiaryName: true, beneficiaryTin: true,
  documentUrl: true, status: true, approvalStep: true, overNote: true, decidedAt: true, closeReason: true, paidAt: true, createdAt: true,
  site: { select: { id: true, name: true } },
  item: { select: { id: true, name: true, category: { select: { id: true, name: true } } } },
  shift: { select: { id: true, shift: { select: { name: true } } } },
  creator: person,
  payments: { select: { id: true, paidOn: true, amount: true, method: true, reference: true, note: true, remainingReason: true, receiptUrl: true,
    documents: true, createdAt: true, recorder: person }, orderBy: { createdAt: "asc" } },
} satisfies Prisma.ExpenseSelect;
type ExpenseRow = Prisma.ExpenseGetPayload<{ select: typeof expenseSelect }>;

const present = (e: ExpenseRow) => {
  const paid = e.payments.reduce((t, p) => t.add(p.amount), D(0));
  return {
    ...e,
    amount: Number(e.amount), expenseDate: iso(e.expenseDate),
    shift: e.shift ? { id: e.shift.id, name: e.shift.shift?.name ?? null } : null,
    payments: e.payments.map((p) => ({ ...p, amount: Number(p.amount), paidOn: iso(p.paidOn) })),
    paid: Number(paid), balance: Math.max(Number(D(e.amount).sub(paid)), 0),
    waitingStep: e.status === "pending" ? e.approvalStep + 1 : null,
    waitingStepName: e.status === "pending" ? stepName(TYPE, e.approvalStep + 1) : null,
  };
};

const monthOf = (d: Date) => ({ gte: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), lt: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)) });

export class Expenses {
  constructor(private db: PrismaClient) {}

  private siteScope(actor: AuthUser, siteId?: string | null): Prisma.ExpenseWhereInput {
    if (!isSiteBound(actor)) return siteId ? { siteId } : {};
    if (!actor.siteId) throw forbidden("Your account is not assigned to a station");
    if (siteId && siteId !== actor.siteId) throw forbidden("You can only see your own station's expenses");
    return { siteId: actor.siteId };
  }

  // ── Settings ─────────────────────────────────────────────────────────────

  async settings(actor?: AuthUser) {
    const own = actor && isSiteBound(actor) ? actor.siteId ?? "none" : null;
    const [categories, limits, budgets, sites] = await Promise.all([
      this.db.expenseCategory.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, status: true,
        items: { orderBy: { name: "asc" }, select: { id: true, name: true, description: true, siteAllowed: true, inReport: true, status: true } } } }),
      this.db.expenseLimit.findMany({ orderBy: [{ site: { name: "asc" } }], select: { id: true, amount: true, status: true,
        site: { select: { id: true, name: true } }, item: { select: { id: true, name: true, category: { select: { name: true } } } } } }),
      this.db.siteBudget.findMany({ orderBy: [{ startDate: "desc" }], select: { id: true, amount: true, period: true, startDate: true, endDate: true,
        description: true, status: true, site: { select: { id: true, name: true } } } }),
      this.db.tblSite.findMany({ where: own ? { id: own } : {}, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    return {
      categories, sites,
      limits: limits.map((l) => ({ ...l, amount: Number(l.amount) })),
      budgets: budgets.map((b) => ({ ...b, amount: Number(b.amount), startDate: iso(b.startDate), endDate: iso(b.endDate) })),
    };
  }
  saveCategory(input: z.infer<typeof categorySchema>, id?: string) {
    return id ? this.db.expenseCategory.update({ where: { id }, data: input }) : this.db.expenseCategory.create({ data: input });
  }
  saveItem(input: z.infer<typeof itemSchema>, id?: string) {
    return id ? this.db.expenseItem.update({ where: { id }, data: input }) : this.db.expenseItem.create({ data: input });
  }
  saveLimit(input: z.infer<typeof limitSchema>, userId: string) {
    return this.db.expenseLimit.upsert({
      where: { siteId_itemId: { siteId: input.siteId, itemId: input.itemId } },
      create: { ...input, amount: D(input.amount), createdBy: userId }, update: { amount: D(input.amount), status: input.status },
    });
  }
  saveBudget(input: z.infer<typeof budgetSchema>, id?: string) {
    const data = { ...input, amount: D(input.amount), startDate: day(input.startDate), endDate: day(input.endDate) };
    return id ? this.db.siteBudget.update({ where: { id }, data }) : this.db.siteBudget.create({ data });
  }

  /**
   * What is spent against an item's limit (that month) and the station's budget
   * (its period) on a day, with this amount added: what the form and the
   * approver see.
   */
  async usage(db: PrismaClient | Prisma.TransactionClient, args: { siteId: string; itemId: string; on: Date; adding: number; exceptId?: string }) {
    const not = args.exceptId ? { id: { not: args.exceptId } } : {};
    const [limit, budget] = await Promise.all([
      db.expenseLimit.findFirst({ where: { siteId: args.siteId, itemId: args.itemId, status: "active" }, select: { amount: true } }),
      db.siteBudget.findFirst({ where: { siteId: args.siteId, status: "active", startDate: { lte: args.on }, endDate: { gte: args.on } },
        orderBy: { startDate: "desc" }, select: { amount: true, startDate: true, endDate: true } }),
    ]);
    const spent = async (where: Prisma.ExpenseWhereInput) =>
      Number((await db.expense.aggregate({ where: { siteId: args.siteId, status: { in: [...COUNTED] }, ...not, ...where }, _sum: { amount: true } }))._sum.amount ?? 0);
    const itemSpent = limit ? await spent({ itemId: args.itemId, expenseDate: monthOf(args.on) }) : 0;
    const budgetSpent = budget ? await spent({ expenseDate: { gte: budget.startDate, lte: budget.endDate } }) : 0;
    const out = {
      limit: limit ? { amount: Number(limit.amount), spent: itemSpent, after: itemSpent + args.adding } : null,
      budget: budget ? { amount: Number(budget.amount), from: iso(budget.startDate), to: iso(budget.endDate), spent: budgetSpent, after: budgetSpent + args.adding } : null,
    };
    const over: string[] = [];
    if (out.limit && out.limit.after > out.limit.amount) over.push(`item limit ${money(out.limit.amount)} a month: ${money(out.limit.after)} with this one`);
    if (out.budget && out.budget.after > out.budget.amount) over.push(`station budget ${money(out.budget.amount)} (${out.budget.from} to ${out.budget.to}): ${money(out.budget.after)} with this one`);
    return { ...out, over: over.length ? `Over the ${over.join("; and the ")}` : null };
  }

  // ── Expenses ─────────────────────────────────────────────────────────────

  async list(query: z.infer<typeof expenseListSchema>, actor: AuthUser) {
    const mySteps = query.waiting === "mine" ? (await stepsSignedBy(this.db, actor.userId)).filter((s) => s.type === TYPE).map((s) => s.step) : [];
    const where: Prisma.ExpenseWhereInput = {
      ...this.siteScope(actor, query.siteId),
      ...(query.status ? { status: query.status } : {}),
      ...(query.itemId ? { itemId: query.itemId } : query.categoryId ? { item: { categoryId: query.categoryId } } : {}),
      ...(query.startDate || query.endDate ? { expenseDate: { ...(query.startDate ? { gte: day(query.startDate) } : {}), ...(query.endDate ? { lte: day(query.endDate) } : {}) } } : {}),
      ...(query.waiting === "mine" ? { status: "pending", approvalStep: { in: mySteps.map((s) => s - 1) } } : {}),
      ...(query.search ? { OR: [{ expenseNo: { contains: query.search } }, { description: { contains: query.search } }, { beneficiaryName: { contains: query.search } }] } : {}),
    };
    const waitingWhere: Prisma.ExpenseWhereInput = { ...this.siteScope(actor), status: "pending", approvalStep: { in: (await stepsSignedBy(this.db, actor.userId)).filter((s) => s.type === TYPE).map((s) => s.step - 1) } };
    const [rows, total, sum, waitingForMe] = await Promise.all([
      this.db.expense.findMany({ where, select: expenseSelect, orderBy: orderByOf<Prisma.ExpenseOrderByWithRelationInput>(query, {
        expenseNo: (dir) => ({ expenseNo: dir }), expenseDate: (dir) => ({ expenseDate: dir }), amount: (dir) => ({ amount: dir }),
        site: (dir) => ({ site: { name: dir } }), item: (dir) => ({ item: { name: dir } }), beneficiary: (dir) => ({ beneficiaryName: dir }), status: (dir) => ({ status: dir }),
      }, [{ expenseDate: "desc" }, { createdAt: "desc" }]), ...paginationArgs(query) }),
      this.db.expense.count({ where }),
      this.db.expense.aggregate({ where, _sum: { amount: true } }),
      this.db.expense.count({ where: waitingWhere }),
    ]);
    return { ...paginatedData(rows.map(present), total, query), totals: { amount: Number(sum._sum.amount ?? 0) }, waitingForMe };
  }

  async find(id: string, actor?: AuthUser) {
    const row = await this.db.expense.findFirst({ where: { id, ...(actor ? this.siteScope(actor) : {}) }, select: { ...expenseSelect, siteId: true, itemId: true } });
    if (!row) throw new NotFoundError("Expense");
    const { siteId, itemId, ...rest } = row;
    return {
      ...present(rest),
      decisions: await decisionsOf(this.db, TYPE, id),
      usage: await this.usage(this.db, { siteId, itemId, on: row.expenseDate, adding: Number(row.amount), exceptId: row.id }),
    };
  }

  async create(input: z.infer<typeof expenseBodySchema>, actor: AuthUser) {
    this.siteScope(actor, input.siteId);
    const item = await this.db.expenseItem.findUnique({ where: { id: input.itemId }, select: { status: true, name: true } });
    if (!item || item.status !== "active") throw new BusinessError("EXPENSE_ITEM", "Choose an active expense item");
    if (input.shiftId && !(await this.db.tblShiftSite.findFirst({ where: { id: input.shiftId, siteId: input.siteId }, select: { id: true } }))) {
      throw new BusinessError("EXPENSE_SHIFT", "That shift is not one of this station's");
    }
    let call: StepCall | null = null;
    const made = await this.db.$transaction(async (tx) => {
      const on = day(input.expenseDate);
      const usage = await this.usage(tx, { siteId: input.siteId, itemId: input.itemId, on, adding: input.amount });
      const site = await tx.tblSite.findUniqueOrThrow({ where: { id: input.siteId }, select: { name: true } });
      const expense = await tx.expense.create({
        data: {
          expenseNo: await this.number(tx, on), siteId: input.siteId, itemId: input.itemId, amount: D(input.amount), expenseDate: on,
          description: input.description, beneficiaryName: input.beneficiaryName, beneficiaryTin: input.beneficiaryTin,
          shiftId: input.shiftId ?? null, documentUrl: input.documentUrl, overNote: usage.over, createdBy: actor.userId,
        },
        select: { id: true, expenseNo: true },
      });
      call = await announceStep(tx, {
        type: TYPE, documentId: expense.id, step: 1, createdBy: actor.userId, link: `/expenses?open=${expense.id}`,
        title: `Expense ${expense.expenseNo} waits for you`,
        description: `${money(input.amount)} at ${site.name} for ${item.name}${usage.over ? ` — ${usage.over}` : ""}`,
      });
      return expense;
    });
    void emailStepApprovers(this.db, call);
    return this.find(made.id);
  }

  private async number(tx: Prisma.TransactionClient, on: Date) {
    const prefix = `EXP-${iso(on)!.replaceAll("-", "")}-`;
    const last = await tx.expense.findFirst({ where: { expenseNo: { startsWith: prefix } }, orderBy: { expenseNo: "desc" }, select: { expenseNo: true } });
    const next = last ? Number(last.expenseNo.slice(prefix.length)) + 1 : 1;
    return `${prefix}${String(next).padStart(4, "0")}`;
  }

  private waitsFor(row: { status: string; approvalStep: number }, step: number) {
    if (row.status !== "pending") throw new BusinessError("EXPENSE_CLOSED", `This expense is already ${row.status}`);
    if (row.approvalStep !== step - 1) throw new BusinessError("EXPENSE_STEP", `It waits for ${stepName(TYPE, row.approvalStep + 1)}, not ${stepName(TYPE, step)}`);
  }

  async sign(id: string, step: number, userId: string, comment: string | null, confirmOver: boolean, viaEmail = false) {
    await assertSignsStep(this.db, userId, TYPE, step);
    let call: StepCall | null = null;
    await this.db.$transaction(async (tx) => {
      const row = await tx.expense.findUnique({ where: { id }, select: { ...expenseSelect, siteId: true, itemId: true } });
      if (!row) throw new NotFoundError("Expense");
      this.waitsFor(row, step);
      if (step === LAST) {
        // The limit as it stands now: others may have been approved meanwhile.
        const usage = await this.usage(tx, { siteId: row.siteId, itemId: row.itemId, on: row.expenseDate, adding: Number(row.amount), exceptId: id });
        if (usage.over && !confirmOver) throw new BusinessError("EXPENSE_OVER_LIMIT", `${usage.over}. Confirm to approve it anyway.`, 422, usage);
        if (usage.over) await tx.expense.update({ where: { id }, data: { overNote: usage.over } });
      }
      const claimed = await tx.expense.updateMany({ where: { id, status: "pending", approvalStep: step - 1 },
        data: { approvalStep: step, ...(step === LAST ? { status: "approved", decidedAt: new Date() } : {}) } });
      if (claimed.count !== 1) throw new BusinessError("EXPENSE_MOVED", "Someone acted on it a moment ago: open it again");
      const note = confirmOver && step === LAST ? [comment, "Approved over the limit/budget"].filter(Boolean).join(" — ") : comment;
      await recordDecision(tx, { type: TYPE, documentId: id, step, userId, decision: "approved", comment: note, viaEmail });
      const what = `${money(row.amount)} at ${row.site.name} for ${row.item.name}`;
      if (step < LAST) {
        call = await announceStep(tx, { type: TYPE, documentId: id, step: step + 1, createdBy: userId, link: `/expenses?open=${id}`,
          title: `Expense ${row.expenseNo} waits for you`, description: what });
        return;
      }
      await notify(tx, { type: TYPE, title: `Expense ${row.expenseNo} approved`, link: `/expenses?open=${id}`, createdBy: userId,
        userIds: [row.creator.id], description: `${what}: it may now be paid.` });
    });
    void emailStepApprovers(this.db, call);
    return this.find(id);
  }

  async reject(id: string, step: number, userId: string, comment: string, viaEmail = false) {
    await assertSignsStep(this.db, userId, TYPE, step);
    await this.db.$transaction(async (tx) => {
      const row = await tx.expense.findUnique({ where: { id }, select: expenseSelect });
      if (!row) throw new NotFoundError("Expense");
      this.waitsFor(row, step);
      const claimed = await tx.expense.updateMany({ where: { id, status: "pending", approvalStep: step - 1 }, data: { status: "rejected", decidedAt: new Date(), closeReason: comment } });
      if (claimed.count !== 1) throw new BusinessError("EXPENSE_MOVED", "Someone acted on it a moment ago: open it again");
      await recordDecision(tx, { type: TYPE, documentId: id, step, userId, decision: "rejected", comment, viaEmail });
      await notify(tx, { type: TYPE, title: `Expense ${row.expenseNo} rejected`, link: `/expenses?open=${id}`, createdBy: userId,
        userIds: [row.creator.id], description: `${stepName(TYPE, step)}: ${comment}` });
    });
    return this.find(id);
  }

  /** Withdrawn while nobody has signed it: by its maker, or anyone who manages expenses. */
  async cancel(id: string, reason: string, actor: AuthUser) {
    const row = await this.db.expense.findFirst({ where: { id, ...this.siteScope(actor) }, select: { status: true, approvalStep: true, createdBy: true } });
    if (!row) throw new NotFoundError("Expense");
    if (row.status !== "pending") throw new BusinessError("EXPENSE_CLOSED", `This expense is already ${row.status}`);
    if (row.createdBy !== actor.userId && !actor.permissions.includes("expenses.manage")) throw forbidden("Only its maker or a manager may cancel it");
    const done = await this.db.expense.updateMany({ where: { id, status: "pending" }, data: { status: "cancelled", decidedAt: new Date(), closeReason: reason } });
    if (done.count !== 1) throw new BusinessError("EXPENSE_MOVED", "Someone acted on it a moment ago: open it again");
    return this.find(id);
  }

  /** A payment on an approved expense; the one that settles it marks it paid. */
  async pay(id: string, input: z.infer<typeof paymentSchema>, documents: string[], userId: string) {
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Expense WHERE id = ${id} FOR UPDATE`;
      const row = await tx.expense.findUnique({ where: { id }, select: { status: true, amount: true, expenseNo: true, createdBy: true, payments: { select: { amount: true } } } });
      if (!row) throw new NotFoundError("Expense");
      if (row.status !== "approved") throw new BusinessError("EXPENSE_NOT_APPROVED", row.status === "paid" ? "This expense is already paid" : "Only an approved expense can be paid");
      const left = D(row.amount).sub(row.payments.reduce((t, p) => t.add(p.amount), D(0)));
      if (D(input.amount).gt(left)) throw new BusinessError("EXPENSE_OVERPAID", `Only ${money(left)} is left to pay`);
      await tx.expensePayment.create({ data: {
        expenseId: id, paidOn: day(input.paidOn), amount: D(input.amount), method: input.method, reference: input.reference, note: input.note,
        remainingReason: input.remainingReason, receiptUrl: input.receiptUrl, documents: documents.length ? documents : Prisma.JsonNull, recordedBy: userId,
      } });
      if (D(input.amount).eq(left)) {
        await tx.expense.update({ where: { id }, data: { status: "paid", paidAt: day(input.paidOn) } });
        await notify(tx, { type: TYPE, title: `Expense ${row.expenseNo} paid`, link: `/expenses?open=${id}`, createdBy: userId, userIds: [row.createdBy], description: `${money(row.amount)} paid.` });
      }
    });
    return this.find(id);
  }

  handler(): ApprovalHandler {
    return {
      describe: async (documentId) => {
        const row = await this.db.expense.findUnique({ where: { id: documentId }, select: expenseSelect });
        if (!row) return null;
        const e = present(row);
        return {
          title: `Expense ${e.expenseNo}`, link: `/expenses?open=${e.id}`, waitingStep: e.waitingStep,
          facts: [
            ["Station", e.site.name], ["Item", `${e.item.category.name} › ${e.item.name}`], ["Amount", money(e.amount)], ["Date", e.expenseDate ?? ""],
            ...(e.beneficiaryName ? [["Paid to", `${e.beneficiaryName}${e.beneficiaryTin ? ` (TIN ${e.beneficiaryTin})` : ""}`] as [string, string]] : []),
            ...(e.description ? [["Why", e.description] as [string, string]] : []),
            ...(e.overNote ? [["Over", e.overNote] as [string, string]] : []),
            ["Made by", `${e.creator.firstName} ${e.creator.lastName}`],
          ],
        };
      },
      // An emailed approval never confirms an overrun by itself: that needs the page.
      decide: (documentId, step, userId, decision, comment, viaEmail) =>
        decision === "approved" ? this.sign(documentId, step, userId, comment, false, viaEmail) : this.reject(documentId, step, userId, comment ?? "", viaEmail),
    };
  }
}
