import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { paginatedData, paginationArgs, orderByOf, sortQuerySchema } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { testedAmounts } from "../pump-tests/pump-tests.js";
import { announceStep, assertSignsStep, emailStepApprovers, recordDecision, stepName, type ApprovalHandler } from "../approvals/approvals.js";
import { notify } from "../notices/notices.js";

const TYPE = "CASH_REPORT" as const;
const link = (id: string) => `/cash-reports?open=${id}`;
const money = (value: Prisma.Decimal | number) => Number(value).toLocaleString("en-US");

/**
 * Cash reports, as the old system kept them (tbl_cash_report): a station
 * declares the cash it banked for a sales day — amount, bank, deposit day,
 * slip number and slip — and head office approves or rejects it.
 *
 * Beside each report: the cash the station should have banked that day — what
 * the meters sold less the card, coupon and credit sales and the takings per
 * payment mode (MoMo, Visa, cheque…), plus cash shop sales — and the gap. Days with cash expected and no report show as missing,
 * unless the day is a skip date.
 */

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const KIGALI = 2 * 3600_000;
const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const day = (s: string | Date) => new Date(`${typeof s === "string" ? s.slice(0, 10) : iso(s)}T00:00:00Z`);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "A date, YYYY-MM-DD").transform((v) => v.slice(0, 10));
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);

export const cashListSchema = pagedDatesQuerySchema.merge(sortQuerySchema).extend({
  siteId: uuidSchema.optional(), status: z.enum(["pending", "approved", "rejected"]).optional(), search: z.string().trim().max(100).optional(),
});
export const cashBodySchema = z.object({
  siteId: uuidSchema, salesDate: dateSchema, depositDate: dateSchema, amount: z.coerce.number().positive().max(1e13),
  bankId: uuidSchema.nullish(), reference: text(191), documentUrl: text(512), shiftId: uuidSchema.nullish(),
}).refine((b) => b.depositDate >= b.salesDate, { path: ["depositDate"], message: "Money is banked on or after the sales day" });
export const decideSchema = z.object({ decision: z.enum(["approved", "rejected"]), note: text(2000) })
  .refine((b) => b.decision === "approved" || (b.note && b.note.length >= 3), { path: ["note"], message: "Say why it is rejected" });
/** Many at once: the same decision, and for a rejection the same reason, on each. */
export const decideManySchema = z.object({
  ids: z.array(uuidSchema).min(1, "Choose at least one report").max(500, "At most 500 at once"),
  decision: z.enum(["approved", "rejected"]), note: text(2000),
}).refine((b) => b.decision === "approved" || (b.note && b.note.length >= 3), { path: ["note"], message: "Say why they are rejected" });
export const skipSchema = z.object({ siteId: uuidSchema, from: dateSchema, to: dateSchema, comment: text(2000) })
  .refine((b) => b.to >= b.from, { path: ["to"], message: "The last day comes after the first" });
export const missingSchema = z.object({ siteId: uuidSchema.optional(), from: dateSchema, to: dateSchema });
export const bankSchema = z.object({ shortName: z.string().trim().min(2).max(80), name: z.string().trim().min(2).max(191), accountNo: text(80), status: z.enum(["active", "inactive"]).default("active") });

const person = { select: { id: true, firstName: true, lastName: true } } as const;
const reportSelect = {
  id: true, salesDate: true, depositDate: true, amount: true, reference: true, documentUrl: true, status: true, decidedAt: true, decisionNote: true, createdAt: true,
  site: { select: { id: true, name: true } }, bank: { select: { id: true, shortName: true, name: true } },
  shift: { select: { id: true, shift: { select: { name: true } } } }, reporter: person, decider: person,
} satisfies Prisma.CashReportSelect;
type ReportRow = Prisma.CashReportGetPayload<{ select: typeof reportSelect }>;
const present = (r: ReportRow) => ({
  ...r, amount: Number(r.amount), salesDate: iso(r.salesDate), depositDate: iso(r.depositDate),
  shift: r.shift ? { id: r.shift.id, name: r.shift.shift?.name ?? null } : null,
});

export class CashReports {
  constructor(private db: PrismaClient) {}

  private scope(actor: AuthUser, siteId?: string | null): { siteId?: string } {
    if (!isSiteBound(actor)) return siteId ? { siteId } : {};
    if (!actor.siteId) throw forbidden("Your account is not assigned to a station");
    if (siteId && siteId !== actor.siteId) throw forbidden("You can only see your own station's reports");
    return { siteId: actor.siteId };
  }

  /**
   * The cash a station should have banked for a Kigali day. Fuel sold for cash
   * is not recorded sale by sale, so it is what the meters sold (pump index
   * litres × price) less the sales recorded on cards, coupons and credit, less what
   * was taken on another payment mode with no sale of its own (StationTaking),
   * less pump tests not rejected (counted by the meter, poured back);
   * plus approved shop sales paid in cash.
   */
  async cashSold(siteIds: string[], from: string, to: string) {
    type Day = { meters: number; nonCash: number; tests: number; fuel: number; shop: number };
    if (!siteIds.length) return new Map<string, Day>();
    const start = new Date(Date.parse(`${from}T00:00:00Z`) - KIGALI), end = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000 - KIGALI);
    const [meters, recorded, shop, takings, tests] = await Promise.all([
      this.db.$queryRaw<Array<{ siteId: string; d: Date; amt: Prisma.Decimal }>>`
        SELECT siteId, dateOn d, SUM((endIndex - startIndex) * sellingPrice) amt FROM PumpIndex
        WHERE siteId IN (${Prisma.join(siteIds)}) AND dateOn BETWEEN ${day(from)} AND ${day(to)} AND endIndex > startIndex
        GROUP BY siteId, dateOn`,
      // Sales recorded on anything but cash: their whole amount, less what they paid in cash.
      this.db.$queryRaw<Array<{ siteId: string; d: Date; amt: Prisma.Decimal }>>`
        SELECT t.siteId, DATE(t.createdAt + INTERVAL 2 HOUR) d,
          SUM(t.amount) - COALESCE(SUM((SELECT SUM(p.amount) FROM GeneralTransactionPayment p JOIN CompanyAccount a ON a.id = p.accountId
            WHERE p.transactionId = t.id AND a.type = 'cash')), 0) amt
        FROM GeneralTransaction t
        WHERE t.status = 'confirmed' AND t.siteId IN (${Prisma.join(siteIds)}) AND t.createdAt >= ${start} AND t.createdAt < ${end}
        GROUP BY t.siteId, d`,
      this.db.$queryRaw<Array<{ siteId: string; d: Date; amt: Prisma.Decimal }>>`
        SELECT s.siteId, s.saleDate d, SUM(p.amount) amt
        FROM LubBaySalePayment p JOIN LubBaySale s ON s.id = p.saleId JOIN CompanyAccount a ON a.id = p.accountId
        WHERE a.type = 'cash' AND s.status = 'approved' AND s.siteId IN (${Prisma.join(siteIds)}) AND s.saleDate BETWEEN ${day(from)} AND ${day(to)}
        GROUP BY s.siteId, s.saleDate`,
      this.db.$queryRaw<Array<{ siteId: string; d: Date; amt: Prisma.Decimal }>>`
        SELECT t.siteId, t.dateOn d, SUM(t.amount) amt FROM StationTaking t JOIN CompanyAccount a ON a.id = t.accountId
        WHERE a.type <> 'cash' AND t.status <> 'rejected' AND t.siteId IN (${Prisma.join(siteIds)}) AND t.dateOn BETWEEN ${day(from)} AND ${day(to)}
        GROUP BY t.siteId, t.dateOn`,
      testedAmounts(this.db, siteIds, day(from), day(to)),
    ]);
    const out = new Map<string, Day>();
    const at = (siteId: string, d: Date) => { const k = `${siteId}|${iso(d)}`; if (!out.has(k)) out.set(k, { meters: 0, nonCash: 0, tests: 0, fuel: 0, shop: 0 }); return out.get(k)!; };
    for (const r of meters) at(r.siteId, r.d).meters += Number(r.amt);
    for (const r of [...recorded, ...takings]) at(r.siteId, r.d).nonCash += Number(r.amt);
    for (const r of shop) at(r.siteId, r.d).shop += Number(r.amt);
    for (const r of tests) at(r.siteId, r.dateOn).tests += r.amount;
    for (const v of out.values()) v.fuel = Math.max(Math.round((v.meters - v.nonCash - v.tests) * 100) / 100, 0);
    return out;
  }

  private async withCash(rows: ReportRow[]) {
    if (!rows.length) return [];
    const days = rows.map((r) => iso(r.salesDate)!).sort();
    const sold = await this.cashSold([...new Set(rows.map((r) => r.site.id))], days[0]!, days[days.length - 1]!);
    // Every report for the same station and day shares that day's takings.
    const reported = new Map<string, number>();
    for (const r of rows) if (r.status !== "rejected") reported.set(`${r.site.id}|${iso(r.salesDate)}`, (reported.get(`${r.site.id}|${iso(r.salesDate)}`) ?? 0) + Number(r.amount));
    return rows.map((r) => {
      const key = `${r.site.id}|${iso(r.salesDate)}`;
      const c = sold.get(key) ?? { meters: 0, nonCash: 0, tests: 0, fuel: 0, shop: 0 };
      const total = c.fuel + c.shop;
      return { ...present(r), cashSold: { meters: c.meters, nonCash: c.nonCash, tests: c.tests, fuel: c.fuel, shop: c.shop, total },
        dayReported: reported.get(key) ?? 0, gap: (reported.get(key) ?? 0) - total };
    });
  }

  async list(query: z.infer<typeof cashListSchema>, actor: AuthUser) {
    const where: Prisma.CashReportWhereInput = {
      ...this.scope(actor, query.siteId), ...(query.status ? { status: query.status } : {}),
      ...(query.startDate || query.endDate ? { salesDate: { ...(query.startDate ? { gte: day(query.startDate) } : {}), ...(query.endDate ? { lte: day(query.endDate) } : {}) } } : {}),
      ...(query.search ? { OR: [{ reference: { contains: query.search } }, { site: { name: { contains: query.search } } }] } : {}),
    };
    const [rows, total, sum] = await Promise.all([
      this.db.cashReport.findMany({ where, select: reportSelect, orderBy: orderByOf<Prisma.CashReportOrderByWithRelationInput>(query, {
        salesDate: (dir) => ({ salesDate: dir }), depositDate: (dir) => ({ depositDate: dir }), amount: (dir) => ({ amount: dir }),
        site: (dir) => ({ site: { name: dir } }), bank: (dir) => ({ bank: { shortName: dir } }), status: (dir) => ({ status: dir }),
      }, [{ salesDate: "desc" }, { createdAt: "desc" }]), ...paginationArgs(query) }),
      this.db.cashReport.count({ where }),
      this.db.cashReport.aggregate({ where, _sum: { amount: true } }),
    ]);
    return { ...paginatedData(await this.withCash(rows), total, query), totals: { amount: Number(sum._sum.amount ?? 0) } };
  }

  async find(id: string, actor: AuthUser) {
    const row = await this.db.cashReport.findFirst({ where: { id, ...this.scope(actor) }, select: reportSelect });
    if (!row) throw new NotFoundError("Cash report");
    return (await this.withCash([row]))[0]!;
  }

  async create(input: z.infer<typeof cashBodySchema>, actor: AuthUser) {
    this.scope(actor, input.siteId);
    if (input.bankId && !(await this.db.bank.findFirst({ where: { id: input.bankId, status: "active" }, select: { id: true } }))) throw new BusinessError("CASH_BANK", "Choose an active bank");
    if (input.shiftId && !(await this.db.tblShiftSite.findFirst({ where: { id: input.shiftId, siteId: input.siteId }, select: { id: true } }))) throw new BusinessError("CASH_SHIFT", "That shift is not one of this station's");
    const { row, call } = await this.db.$transaction(async (tx) => {
      const row = await tx.cashReport.create({
        data: { siteId: input.siteId, salesDate: day(input.salesDate), depositDate: day(input.depositDate), amount: D(input.amount), bankId: input.bankId ?? null,
          reference: input.reference, documentUrl: input.documentUrl, shiftId: input.shiftId ?? null, reportedBy: actor.userId },
        select: { id: true, amount: true, salesDate: true, site: { select: { name: true } } },
      });
      const call = await announceStep(tx, {
        type: TYPE, documentId: row.id, step: 1, link: link(row.id), createdBy: actor.userId,
        title: `Cash report from ${row.site.name} waits for you`,
        description: `${money(row.amount)} banked for ${row.salesDate.toISOString().slice(0, 10)}.`,
      });
      return { row, call };
    });
    void emailStepApprovers(this.db, call);
    return this.find(row.id, actor);
  }

  /** One report, by its approver (Approvals page, "Cash reports"). */
  async decide(id: string, decision: "approved" | "rejected", note: string | null, actor: AuthUser) {
    await this.decideAs(id, decision, note, actor.userId, this.scope(actor), false);
    return this.find(id, actor);
  }

  /**
   * The decision itself, by an approver of the step: from the page (limited to
   * the stations the person sees) or from an emailed link (no login: the link
   * is the proof, and its owner signs this step wherever the station is).
   */
  private async decideAs(id: string, decision: "approved" | "rejected", note: string | null, userId: string, scope: { siteId?: string }, viaEmail: boolean) {
    await assertSignsStep(this.db, userId, TYPE, 1);
    await this.db.$transaction(async (tx) => {
      const done = await tx.cashReport.updateMany({ where: { id, status: "pending", ...scope },
        data: { status: decision, decidedBy: userId, decidedAt: new Date(), decisionNote: note } });
      if (done.count !== 1) throw new BusinessError("CASH_DECIDED", "Only a report waiting for a decision can be approved or rejected");
      await recordDecision(tx, { type: TYPE, documentId: id, step: 1, userId, decision, comment: note, viaEmail });
      const report = await tx.cashReport.findUniqueOrThrow({ where: { id }, select: { reportedBy: true, salesDate: true, site: { select: { name: true } } } });
      await notify(tx, {
        type: TYPE, title: `Cash report of ${report.site.name}, ${report.salesDate.toISOString().slice(0, 10)}, ${decision}`,
        description: note ?? (decision === "approved" ? "Approved." : "Rejected."), link: link(id), createdBy: userId,
        userIds: [report.reportedBy],
      });
    });
  }

  /**
   * What an emailed link shows and does (approvals-link routes): the report,
   * the cash the station should have banked that day and the gap, then the
   * decision. A pending report waits for step 1; a decided one for nothing.
   */
  handler(): ApprovalHandler {
    return {
      describe: async (documentId) => {
        const row = await this.db.cashReport.findUnique({ where: { id: documentId }, select: reportSelect });
        if (!row) return null;
        const r = (await this.withCash([row]))[0]!;
        const person = (p: { firstName: string; lastName: string } | null) => (p ? `${p.firstName} ${p.lastName}` : "");
        return {
          title: `Cash report of ${r.site.name}, ${r.salesDate}`, link: link(r.id), waitingStep: r.status === "pending" ? 1 : null,
          facts: [
            ["Station", r.site.name], ["Sales day", r.salesDate ?? ""], ["Banked", money(r.amount)],
            ["Expected cash", money(r.cashSold.total)], ["Gap", money(r.gap)],
            ["Bank", r.bank ? r.bank.shortName ?? r.bank.name : ""], ["Deposit day", r.depositDate ?? ""], ["Slip", r.reference ?? ""],
            ...(r.shift?.name ? [["Shift", r.shift.name] as [string, string]] : []),
            ["Reported by", person(r.reporter)],
          ],
        };
      },
      // Step 1 is the only step; a rejection says why, as on the page.
      decide: (documentId, _step, userId, decision, comment, viaEmail) => this.decideAs(documentId, decision, comment, userId, {}, viaEmail),
    };
  }

  /**
   * Many reports at once, all the same way. Those no longer waiting (decided
   * by someone else meanwhile) are skipped and counted, not an error.
   */
  async decideMany(ids: string[], decision: "approved" | "rejected", note: string | null, actor: AuthUser) {
    await assertSignsStep(this.db, actor.userId, TYPE, 1);
    const unique = [...new Set(ids)];
    return this.db.$transaction(async (tx) => {
      const waiting = await tx.cashReport.findMany({ where: { id: { in: unique }, status: "pending", ...this.scope(actor) }, select: { id: true, reportedBy: true } });
      const chosen = waiting.map((r) => r.id);
      const at = new Date();
      const done = await tx.cashReport.updateMany({ where: { id: { in: chosen }, status: "pending" },
        data: { status: decision, decidedBy: actor.userId, decidedAt: at, decisionNote: note } });
      if (done.count !== chosen.length) throw new BusinessError("CASH_MOVED", "Someone decided some of these a moment ago: try again");
      await tx.approvalDecision.createMany({ data: chosen.map((documentId) => ({
        type: TYPE, documentId, step: 1, stepName: stepName(TYPE, 1), userId: actor.userId, decision, comment: note, createdAt: at,
      })) });
      // One notice to each person whose reports were decided, not one a report.
      const byReporter = new Map<string, string[]>();
      for (const r of waiting) byReporter.set(r.reportedBy, [...(byReporter.get(r.reportedBy) ?? []), r.id]);
      for (const [reporter, ids] of byReporter) {
        await notify(tx, {
          type: TYPE, title: ids.length === 1 ? `Your cash report was ${decision}` : `${ids.length} of your cash reports were ${decision}`,
          description: note ?? (decision === "approved" ? "Approved." : "Rejected."),
          link: ids.length === 1 ? link(ids[0]!) : "/cash-reports", createdBy: actor.userId, userIds: [reporter],
        });
      }
      return { decided: chosen.length, skipped: unique.length - chosen.length, decision };
    }, { timeout: 30_000 });
  }

  /** Days with cash sales and no report (pending or approved), skip dates left out. */
  async missing(query: z.infer<typeof missingSchema>, actor: AuthUser) {
    const { siteId } = this.scope(actor, query.siteId);
    const sites = await this.db.tblSite.findMany({ where: siteId ? { id: siteId } : {}, select: { id: true, name: true } });
    const sold = await this.cashSold(sites.map((s) => s.id), query.from, query.to);
    const [reports, skips] = await Promise.all([
      this.db.cashReport.findMany({ where: { siteId: { in: sites.map((s) => s.id) }, status: { not: "rejected" }, salesDate: { gte: day(query.from), lte: day(query.to) } }, select: { siteId: true, salesDate: true } }),
      this.db.siteSkipDate.findMany({ where: { siteId: { in: sites.map((s) => s.id) }, day: { gte: day(query.from), lte: day(query.to) } }, select: { siteId: true, day: true } }),
    ]);
    const covered = new Set([...reports.map((r) => `${r.siteId}|${iso(r.salesDate)}`), ...skips.map((s) => `${s.siteId}|${iso(s.day)}`)]);
    const name = new Map(sites.map((s) => [s.id, s.name]));
    return [...sold.entries()].filter(([k, c]) => c.fuel + c.shop > 0 && !covered.has(k))
      .map(([k, c]) => { const [site, d] = k.split("|"); return { site: { id: site!, name: name.get(site!) ?? "" }, salesDate: d!, cashSold: c.fuel + c.shop }; })
      .sort((a, b) => b.salesDate.localeCompare(a.salesDate) || a.site.name.localeCompare(b.site.name));
  }

  // ── Skip dates ───────────────────────────────────────────────────────────

  async skipDates(actor: AuthUser, siteId?: string) {
    const rows = await this.db.siteSkipDate.findMany({ where: this.scope(actor, siteId), orderBy: { day: "desc" }, take: 500,
      select: { id: true, day: true, comment: true, createdAt: true, site: { select: { id: true, name: true } }, creator: person } });
    return rows.map((r) => ({ ...r, day: iso(r.day) }));
  }
  async addSkipDates(input: z.infer<typeof skipSchema>, actor: AuthUser) {
    this.scope(actor, input.siteId);
    const days: Date[] = [];
    for (let d = day(input.from); d <= day(input.to); d = new Date(d.getTime() + 86_400_000)) days.push(d);
    if (days.length > 62) throw new BusinessError("SKIP_TOO_LONG", "At most 62 days at once");
    const made = await this.db.siteSkipDate.createMany({ data: days.map((d) => ({ siteId: input.siteId, day: d, comment: input.comment, createdBy: actor.userId })), skipDuplicates: true });
    return { added: made.count, already: days.length - made.count };
  }
  async removeSkipDate(id: string, actor: AuthUser) {
    const done = await this.db.siteSkipDate.deleteMany({ where: { id, ...this.scope(actor) } });
    if (done.count !== 1) throw new NotFoundError("Skip date");
    return { removed: 1 };
  }

  // ── Banks ────────────────────────────────────────────────────────────────

  /** The form's choices: the stations this user may report for, and the active banks. */
  async pickers(actor: AuthUser) {
    const { siteId } = this.scope(actor);
    const [sites, banks] = await Promise.all([
      this.db.tblSite.findMany({ where: siteId ? { id: siteId } : {}, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.bank.findMany({ where: { status: "active" }, select: { id: true, shortName: true, name: true }, orderBy: { shortName: "asc" } }),
    ]);
    return { sites, banks };
  }

  banks() { return this.db.bank.findMany({ orderBy: { shortName: "asc" } }); }
  saveBank(input: z.infer<typeof bankSchema>, id?: string) {
    return id ? this.db.bank.update({ where: { id }, data: input }) : this.db.bank.create({ data: input });
  }
}
