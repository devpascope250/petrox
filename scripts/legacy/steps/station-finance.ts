/**
 * Phase 7 — station finance, as the old system kept it:
 *
 *   banks             tbl_bank                → Bank (matched by short name)
 *   expenses          tbl_expense_categories  → ExpenseCategory
 *                     tbl_expense_items       → ExpenseItem (site_allowed / report_status kept as flags)
 *                     tbl_site_expense_limitations → ExpenseLimit
 *                     tbl_site_budgets        → SiteBudget
 *                     tbl_site_expenses       → Expense, as it stood: pending stays pending (step 0),
 *                                               approved = Verify + Approve signed by who did it, paid = paid
 *                     tbl_payments            → ExpensePayment (method = the old pay mode's name)
 *   cash-reports      tbl_cash_report         → CashReport (status from CASH_STATUS)
 *                     tbl_skip_dates          → SiteSkipDate
 *   attendant-losses  tbl_loss_pomp           → AttendantLoss (pompist = old user, when carried over)
 *   card-applications tbl_card_application    → CardApplication
 *
 * Old documents stay on the old server. They are linked from
 * LEGACY_EXPENSE_DOCS_URL / LEGACY_CASH_DOCS_URL; while one is not set, the
 * file name is listed in the report and the link is left empty — a later run
 * with the setting fills the empty links in (nothing else changes).
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const D = (v: unknown) => new Prisma.Decimal(String(v ?? 0));
const utc = (d: Date | null) => (d ? new Date(d.getTime() - 2 * 3600_000) : null);
const day = (d: Date | string | null) => (d ? new Date(`${(typeof d === "string" ? d : d.toISOString()).slice(0, 10)}T00:00:00Z`) : null);
const clean = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const base = (name: string) => (process.env[name] ?? "").replace(/\/+$/, "") || null;
function link(baseUrl: string | null, file: unknown, report: Report, table: string, oldId: unknown) {
  const f = clean(file);
  if (!f) return null;
  if (!baseUrl) { report.skips.push({ table, oldId: String(oldId), reason: `NOTE document ${f}: not linked yet (no address set)` }); return null; }
  return `${baseUrl}/${encodeURIComponent(f)}`;
}

/** The old cash report status → the new one. 0 waits; 1 approved; 2 — see docs/legacy-migration.md. */
export const CASH_STATUS: Record<number, "pending" | "approved" | "rejected"> = { 0: "pending", 1: "approved", 2: "rejected" };

export async function migrateBanks(tx: Tx, ids: IdMap, report: Report) {
  for (const b of await readOld<{ id: number; short: string; name: string; acc: string | null; status: number }>(tx,
    "SELECT bk_id id, bank_short_name short, bank_full_name name, account_no acc, status FROM {old}.tbl_bank ORDER BY bk_id")) {
    if (await ids.has("tbl_bank", b.id)) { report.existing(); continue; }
    const found = await tx.bank.findUnique({ where: { shortName: b.short.trim() }, select: { id: true } });
    const id = found?.id ?? (await tx.bank.create({ data: { shortName: b.short.trim(), name: b.name.trim(), accountNo: clean(b.acc), status: b.status === 1 ? "active" : "inactive" }, select: { id: true } })).id;
    await ids.set("tbl_bank", b.id, "Bank", id, found ? "matched" : "created");
    if (found) report.matched(); else report.created();
  }
}

/** Old station → new station; the old CENTRAL STOCK (site 1) is the central store, not a station. */
async function stationMap(ids: IdMap) {
  const sites = await ids.all("tbl_sites");
  return { get: (old: string) => { const m = sites.get(old); return m && m.newId !== "central" ? m : undefined; } };
}

/** A station's shift from the old shift number (1, 2, 3) — the old tables name the shift, not the station's shift row. */
async function shiftFinder(tx: Tx, ids: IdMap) {
  const shifts = await ids.all("tbl_shift");
  const rows = await tx.tblShiftSite.findMany({ select: { id: true, siteId: true, shiftId: true } });
  const by = new Map(rows.map((r) => [`${r.siteId}|${r.shiftId}`, r.id]));
  return (siteId: string, oldShift: unknown) => {
    const shift = Number(oldShift) > 0 ? shifts.get(String(oldShift))?.newId : undefined;
    return shift ? by.get(`${siteId}|${shift}`) ?? null : null;
  };
}

export async function migrateExpenses(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const [sites, users] = await Promise.all([stationMap(ids), ids.all("tbl_users")]);
  const user = (u: unknown) => (Number(u) > 0 ? users.get(String(u))?.newId : undefined);
  const shiftOf = await shiftFinder(tx, ids);
  const docs = base("LEGACY_EXPENSE_DOCS_URL");

  for (const c of await readOld<{ id: number; name: string; status: number }>(tx, "SELECT category_id id, category_name name, status FROM {old}.tbl_expense_categories ORDER BY category_id")) {
    if (await ids.has("tbl_expense_categories", c.id)) { report.existing(); continue; }
    const name = c.name.replace(/\s+/g, " ").trim();
    const found = await tx.expenseCategory.findUnique({ where: { name }, select: { id: true } });
    const id = found?.id ?? (await tx.expenseCategory.create({ data: { name, status: Number(c.status) === 1 ? "active" : "inactive" }, select: { id: true } })).id;
    await ids.set("tbl_expense_categories", c.id, "ExpenseCategory", id, found ? "matched" : "created");
    if (found) report.matched(); else report.created();
  }
  const categories = await ids.all("tbl_expense_categories");
  for (const i of await readOld<{ id: number; cat: number; name: string; descr: string | null; site: string | null; rep: string | null; status: number }>(tx,
    "SELECT expense_item_id id, category_id cat, expense_name name, description descr, site_allowed site, report_status rep, status FROM {old}.tbl_expense_items ORDER BY expense_item_id")) {
    if (await ids.has("tbl_expense_items", i.id)) { report.existing(); continue; }
    const categoryId = categories.get(String(i.cat))?.newId;
    if (!categoryId) { report.reject("tbl_expense_items", i.id, `${i.name}: category ${i.cat} not carried over`); continue; }
    const name = i.name.replace(/\s+/g, " ").trim();
    const found = await tx.expenseItem.findUnique({ where: { categoryId_name: { categoryId, name } }, select: { id: true } });
    const id = found?.id ?? (await tx.expenseItem.create({ data: {
      categoryId, name, description: clean(i.descr), siteAllowed: i.site === "yes", inReport: i.rep === "yes", status: Number(i.status) === 1 ? "active" : "inactive",
    }, select: { id: true } })).id;
    await ids.set("tbl_expense_items", i.id, "ExpenseItem", id, found ? "matched" : "created");
    if (found) report.matched(); else report.created();
  }
  const items = await ids.all("tbl_expense_items");

  for (const l of await readOld<{ id: number; site: number; item: number; amt: unknown; status: string | null; at: Date | null }>(tx,
    "SELECT limitation_id id, site_id site, expense_item_id item, amount_limitation amt, status, created_at at FROM {old}.tbl_site_expense_limitations ORDER BY limitation_id")) {
    if (await ids.has("tbl_site_expense_limitations", l.id)) { report.existing(); continue; }
    const siteId = sites.get(String(l.site))?.newId, itemId = items.get(String(l.item))?.newId;
    if (!siteId || !itemId) { report.reject("tbl_site_expense_limitations", l.id, Number(l.site) === 1 ? "set for CENTRAL STOCK, which is not a station in the new system" : `site ${l.site} or item ${l.item} not carried over`); continue; }
    const row = await tx.expenseLimit.upsert({ where: { siteId_itemId: { siteId, itemId } },
      create: { siteId, itemId, amount: D(l.amt), status: l.status === "active" ? "active" : "inactive", createdBy: actor.id, createdAt: utc(l.at) ?? new Date() },
      update: { amount: D(l.amt), status: l.status === "active" ? "active" : "inactive" }, select: { id: true } });
    await ids.set("tbl_site_expense_limitations", l.id, "ExpenseLimit", row.id, "created");
    report.created();
  }
  for (const b of await readOld<{ id: number; site: number; amt: unknown; period: string | null; s: Date; e: Date; descr: string | null; status: string | null; at: Date | null }>(tx,
    "SELECT budget_id id, site_id site, budget_amount amt, budget_period period, start_date s, end_date e, description descr, status, created_at at FROM {old}.tbl_site_budgets ORDER BY budget_id")) {
    if (await ids.has("tbl_site_budgets", b.id)) { report.existing(); continue; }
    const siteId = sites.get(String(b.site))?.newId;
    if (!siteId) { report.reject("tbl_site_budgets", b.id, Number(b.site) === 1 ? "set for CENTRAL STOCK, which is not a station in the new system" : `site ${b.site} not carried over`); continue; }
    const row = await tx.siteBudget.create({ data: { siteId, amount: D(b.amt), period: clean(b.period) ?? "monthly", startDate: day(b.s)!, endDate: day(b.e)!,
      description: clean(b.descr), status: b.status === "active" ? "active" : "inactive", createdAt: utc(b.at) ?? new Date() }, select: { id: true } });
    await ids.set("tbl_site_budgets", b.id, "SiteBudget", row.id, "created");
    report.created();
  }

  // ── The expenses ──
  type Row = {
    id: number; site: number; item: number; descr: string | null; amt: unknown; d: Date | null; who: string | null; tin: string | null; shift: number | null;
    doc: string | null; status: string; by: number | null; vby: number | null; aby: number | null; at: Date | null; vat: Date | null; aat: Date | null;
    paidAt: Date | null; rejReason: string | null; rby: number | null; rat: Date | null;
  };
  const rows = await readOld<Row>(tx, `SELECT expense_id id, site_id site, expense_item_id item, description descr, amount amt, expense_date d, beneficiary_name who,
    beneficiary_tin tin, shift_id shift, supporting_document doc, status, created_by \`by\`, verified_by vby, approved_by aby, created_at at, verified_at vat, approved_at aat,
    paid_at paidAt, rejection_reason rejReason, rejected_by rby, rejected_at rat FROM {old}.tbl_site_expenses ORDER BY expense_id`);
  const seq = new Map<string, number>();
  for (const e of rows) {
    const done = await ids.get("tbl_site_expenses", e.id);
    if (done) {
      // A later run with the documents' address fills in an empty link.
      const url = docs ? link(docs, e.doc, report, "tbl_site_expenses", e.id) : null;
      if (url) await tx.expense.updateMany({ where: { id: done, documentUrl: null }, data: { documentUrl: url } });
      report.existing(); continue;
    }
    const siteId = sites.get(String(e.site))?.newId, itemId = items.get(String(e.item))?.newId;
    if (!siteId || !itemId) { report.reject("tbl_site_expenses", e.id, `site ${e.site} or item ${e.item} not carried over`); continue; }
    const status = e.status === "approved" || e.status === "paid" || e.status === "rejected" ? e.status : e.status === "pending" ? "pending" : null;
    if (!status) { report.reject("tbl_site_expenses", e.id, `unknown status ${e.status}`); continue; }
    const on = day(e.d) ?? day(e.at)!;
    const key = on.toISOString().slice(0, 10).replaceAll("-", "");
    seq.set(key, (seq.get(key) ?? (await tx.expense.count({ where: { expenseNo: { startsWith: `EXP-${key}-` } } }))) + 1);
    const createdBy = user(e.by) ?? actor.id;
    const made = await tx.expense.create({ data: {
      expenseNo: `EXP-${key}-${String(seq.get(key)).padStart(4, "0")}`, siteId, itemId, description: clean(e.descr), amount: D(e.amt), expenseDate: on,
      beneficiaryName: clean(e.who), beneficiaryTin: clean(e.tin), shiftId: shiftOf(siteId, e.shift), documentUrl: link(docs, e.doc, report, "tbl_site_expenses", e.id),
      status, approvalStep: status === "approved" || status === "paid" ? 2 : 0,
      decidedAt: status === "pending" ? null : utc(e.aat) ?? utc(e.rat) ?? utc(e.at),
      closeReason: status === "rejected" ? clean(e.rejReason) ?? "rejected in the old system" : null,
      paidAt: status === "paid" ? day(e.paidAt) ?? day(e.aat) : null, createdBy, createdAt: utc(e.at) ?? new Date(),
    }, select: { id: true } });
    const decisions: Prisma.ApprovalDecisionCreateManyInput[] = [];
    if (status === "approved" || status === "paid") {
      decisions.push({ type: "EXPENSE", documentId: made.id, step: 1, stepName: "Verify", userId: user(e.vby) ?? user(e.aby) ?? actor.id, decision: "approved", comment: null, createdAt: utc(e.vat) ?? utc(e.aat) ?? new Date() });
      decisions.push({ type: "EXPENSE", documentId: made.id, step: 2, stepName: "Approve", userId: user(e.aby) ?? actor.id, decision: "approved", comment: null, createdAt: utc(e.aat) ?? new Date() });
    }
    if (status === "rejected") decisions.push({ type: "EXPENSE", documentId: made.id, step: 1, stepName: "Verify", userId: user(e.rby) ?? actor.id, decision: "rejected", comment: clean(e.rejReason), createdAt: utc(e.rat) ?? new Date() });
    if (decisions.length) await tx.approvalDecision.createMany({ data: decisions });
    await ids.set("tbl_site_expenses", e.id, "Expense", made.id, "created");
    report.created();
  }

  const expenses = await ids.all("tbl_site_expenses");
  const modes = new Map((await readOld<{ id: number; name: string }>(tx, "SELECT acc_id id, acc_mode name FROM {old}.tbl_pay_mode")).map((m) => [m.id, m.name.trim()]));
  for (const p of await readOld<{ id: number; exp: number; d: Date | null; amt: unknown; mode: number | null; ref: string | null; note: string | null; rest: string | null;
    receipt: string | null; more: string | null; by: number | null; at: Date | null }>(tx,
    `SELECT payment_id id, expense_id exp, payment_date d, paid_amount amt, payment_method_id mode, transaction_id ref, payment_notes note, remaining_reason rest,
      receipt_file receipt, additional_docs more, recorded_by \`by\`, recorded_at at FROM {old}.tbl_payments ORDER BY payment_id`)) {
    if (await ids.has("tbl_payments", p.id)) { report.existing(); continue; }
    const expenseId = expenses.get(String(p.exp))?.newId;
    if (!expenseId) { report.reject("tbl_payments", p.id, `paid ${D(p.amt).toFixed(2)} on expense ${p.exp}, which no longer exists in the old system`); continue; }
    let more: string[] = [];
    try { more = p.more ? (JSON.parse(p.more) as string[]) : []; } catch { more = [p.more!]; }
    const links = more.map((f) => link(docs, f, report, "tbl_payments", p.id)).filter((u): u is string => Boolean(u));
    const row = await tx.expensePayment.create({ data: {
      expenseId, paidOn: day(p.d) ?? day(p.at)!, amount: D(p.amt), method: modes.get(Number(p.mode)) ?? `Old pay mode ${p.mode ?? "?"}`,
      reference: clean(p.ref), note: clean(p.note), remainingReason: clean(p.rest), receiptUrl: link(docs, p.receipt, report, "tbl_payments", p.id),
      documents: links.length ? links : Prisma.JsonNull, recordedBy: user(p.by) ?? actor.id, createdAt: utc(p.at) ?? new Date(),
    }, select: { id: true } });
    await ids.set("tbl_payments", p.id, "ExpensePayment", row.id, "created");
    report.created();
  }
}

export async function migrateCashReports(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const [sites, users, banks] = await Promise.all([stationMap(ids), ids.all("tbl_users"), ids.all("tbl_bank")]);
  const user = (u: unknown) => (Number(u) > 0 ? users.get(String(u))?.newId : undefined);
  const docs = base("LEGACY_CASH_DOCS_URL");
  for (const r of await readOld<{ id: number; site: number; amt: unknown; bank: number | null; by: number | null; due: Date | null; cashDue: Date | null; aby: number | null;
    comments: string | null; status: number; aat: Date | null; at: Date | null; doc: string | null }>(tx,
    `SELECT report_id id, site_id site, amount_reported amt, bank_used bank, reported_by \`by\`, due_date due, cash_due_date cashDue, approved_by aby, comments,
      status, approved_at aat, created_at at, supporting_doc doc FROM {old}.tbl_cash_report ORDER BY report_id`)) {
    const done = await ids.get("tbl_cash_report", r.id);
    if (done) {
      const url = docs ? link(docs, r.doc, report, "tbl_cash_report", r.id) : null;
      if (url) await tx.cashReport.updateMany({ where: { id: done, documentUrl: null }, data: { documentUrl: url } });
      report.existing(); continue;
    }
    const siteId = sites.get(String(r.site))?.newId;
    if (!siteId) { report.reject("tbl_cash_report", r.id, `site ${r.site} not carried over`); continue; }
    const status = CASH_STATUS[Number(r.status)];
    if (!status) { report.reject("tbl_cash_report", r.id, `unknown status ${r.status}`); continue; }
    const salesDate = day(r.due) ?? day(r.at)!;
    const row = await tx.cashReport.create({ data: {
      siteId, salesDate, depositDate: day(r.cashDue) ?? salesDate, amount: D(r.amt), bankId: Number(r.bank) > 0 ? banks.get(String(r.bank))?.newId ?? null : null,
      reference: clean(r.comments), documentUrl: link(docs, r.doc, report, "tbl_cash_report", r.id), status,
      decidedBy: status === "pending" ? null : user(r.aby) ?? actor.id, decidedAt: status === "pending" ? null : utc(r.aat) ?? utc(r.at),
      reportedBy: user(r.by) ?? actor.id, createdAt: utc(r.at) ?? new Date(),
    }, select: { id: true } });
    await ids.set("tbl_cash_report", r.id, "CashReport", row.id, "created");
    report.created();
  }
  for (const s of await readOld<{ id: number; site: number; d: Date; comment: string | null; by: number | null; at: Date | null }>(tx,
    "SELECT id, site_id site, skip_date d, comment, done_by `by`, created_at at FROM {old}.tbl_skip_dates ORDER BY id")) {
    if (await ids.has("tbl_skip_dates", s.id)) { report.existing(); continue; }
    const siteId = sites.get(String(s.site))?.newId;
    if (!siteId) { report.reject("tbl_skip_dates", s.id, `site ${s.site} not carried over`); continue; }
    const row = await tx.siteSkipDate.upsert({ where: { siteId_day: { siteId, day: day(s.d)! } },
      create: { siteId, day: day(s.d)!, comment: clean(s.comment), createdBy: user(s.by) ?? null, createdAt: utc(s.at) ?? new Date() }, update: {}, select: { id: true } });
    await ids.set("tbl_skip_dates", s.id, "SiteSkipDate", row.id, "created");
    report.created();
  }
}

export async function migrateAttendantLosses(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const [sites, users] = await Promise.all([stationMap(ids), ids.all("tbl_users")]);
  const user = (u: unknown) => (Number(u) > 0 ? users.get(String(u))?.newId : undefined);
  const shiftOf = await shiftFinder(tx, ids);
  for (const l of await readOld<{ id: number; pompist: number | null; site: number; total: unknown; loss: unknown; qty: unknown; d: Date | null; comment: string | null; shift: number | null; status: number; by: number | null }>(tx,
    "SELECT id, pompist, site, totalsells total, loss_amount loss, all_qnt qty, createdOn d, comment, shift, status, doneBy `by` FROM {old}.tbl_loss_pomp ORDER BY id")) {
    if (await ids.has("tbl_loss_pomp", l.id)) { report.existing(); continue; }
    const siteId = sites.get(String(l.site))?.newId;
    if (!siteId) { report.reject("tbl_loss_pomp", l.id, `site ${l.site} not carried over`); continue; }
    if (D(l.loss).isZero()) { report.reject("tbl_loss_pomp", l.id, "loss amount is 0"); continue; }
    const attendantId = user(l.pompist) ?? null;
    if (Number(l.pompist) > 0 && !attendantId) report.skips.push({ table: "tbl_loss_pomp", oldId: String(l.id), reason: `NOTE attendant ${l.pompist} not carried over: recorded with no attendant` });
    // Old status 2 is what every old row has: recorded and closed — approved.
    const status = Number(l.status) === 2 ? "approved" : Number(l.status) === 3 ? "rejected" : "pending";
    const row = await tx.attendantLoss.create({ data: {
      siteId, attendantId, shiftId: shiftOf(siteId, l.shift), day: day(l.d)!, totalSales: D(l.total), amount: D(l.loss),
      quantity: l.qty === null ? null : D(l.qty), comment: clean(l.comment), status, decidedBy: status === "pending" ? null : user(l.by) ?? actor.id,
      decidedAt: status === "pending" ? null : day(l.d), createdBy: user(l.by) ?? actor.id, createdAt: day(l.d) ?? new Date(),
    }, select: { id: true } });
    await ids.set("tbl_loss_pomp", l.id, "AttendantLoss", row.id, "created");
    report.created();
  }
}

export async function migrateCardApplications(tx: Tx, ids: IdMap, report: Report) {
  const [clients, types, sites] = await Promise.all([ids.all("tbl_clients"), ids.all("tbl_card_type"), stationMap(ids)]);
  // Old status: none = waiting, 1 = approved, 2 = delivered (cards handed over), 3 = rejected.
  const STATUS = { 1: "approved", 2: "delivered", 3: "rejected" } as const;
  for (const a of await readOld<{ id: number; client: number; type: number | null; n: number; site: number | null; at: Date | null; conf: Date | null; status: number | null; comment: string | null; card: number | null }>(tx,
    "SELECT appId id, client_id client, card_type type, numbers n, site_id site, date_created at, date_confirmed conf, status, comments comment, card_id card FROM {old}.tbl_card_application ORDER BY appId")) {
    if (await ids.has("tbl_card_application", a.id)) { report.existing(); continue; }
    const clientId = clients.get(String(a.client))?.newId;
    if (!clientId) { report.reject("tbl_card_application", a.id, `client ${a.client} not carried over`); continue; }
    const status = (STATUS[Number(a.status) as keyof typeof STATUS] ?? "pending") as "pending" | "approved" | "delivered" | "rejected";
    const row = await tx.cardApplication.create({ data: {
      clientId, cardTypeId: Number(a.type) > 0 ? types.get(String(a.type))?.newId ?? null : null, quantity: Math.max(Number(a.n) || 1, 1),
      siteId: Number(a.site) > 0 ? sites.get(String(a.site))?.newId ?? null : null, status,
      comment: [clean(a.comment), a.card ? `Old card ${a.card}` : null].filter(Boolean).join(" — ") || null,
      decidedAt: status === "pending" ? null : utc(a.conf), createdAt: utc(a.at) ?? new Date(),
    }, select: { id: true } });
    await ids.set("tbl_card_application", a.id, "CardApplication", row.id, "created");
    report.created();
  }
}
