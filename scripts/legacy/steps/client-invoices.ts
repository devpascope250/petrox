/**
 * Client invoices (phase 6): the post-paid bills, what was paid on them, and
 * the clients' terms (decided with the user 2026-12-11).
 *
 *   tbl_clients terms     → Client.creditLimit (limitation_amount, when switched on),
 *                           paymentDays (payment_days), overdueDays (overduepyt)
 *   tbl_invoice           → one ClientInvoice per invoice_code, its rows its lines:
 *     type 1 card sale, 2 credit sale (tbl_transaction), 4 credit sale (tbl_nozzle_trans, the
 *     credit-sales step), 3 a service (tbl_provided_services: kept as the old id until services move)
 *     approve_status NULL → pending at the step it reached, 2 → approved, 3 → rejected;
 *     the signatures (verifiedby/approved_by/rejected_by) become ApprovalDecision rows.
 *     A line copies what the old invoice said (amount, Discount, subsidy_amt); the product,
 *     site, plate and card come from the sale. The sale gets the invoice's id while the
 *     invoice is pending or approved — a rejected one frees it, as in the new app.
 *     Due and overdue dates come from the client's terms, as at approval.
 *   tbl_invopyt (sts 1)   → ClientInvoicePayment with its allocation to the invoice it names.
 *     direct / no type / distributed → paid into an account (bank_id); advance_apply /
 *     advance_fifo → from the wallet. Nothing is moved on wallets: the old advances are
 *     already the wallets' balances (phase 1), so these are their history only.
 *     Paid beyond what the invoice still needed → toWallet (history, likewise).
 *   sts 0 payments are listed (not counted in the old system either).
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { clean, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const utc = (d: Date) => new Date(d.getTime() - 2 * 3600_000);
const D = (v: unknown) => new Prisma.Decimal(String(v ?? 0));
const day = (d: Date) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400_000);
const note = (v: string | null) => { const c = clean(v); return c && !/^[-*.\s]+$/.test(c) ? c : null; };

type Line = {
  id: number; code: string; type: number; client: number; ref: number; genAt: Date | null; invDate: Date | null;
  amount: unknown; disc: unknown; sub: unknown; doneBy: number | null; sts: number; approve: number | null;
  verifiedBy: number | null; verifiedAt: Date | null; verifyNote: string | null;
  approvedBy: number | null; approvedAt: Date | null; approveNote: string | null;
  rejectedBy: number | null; rejectedAt: Date | null; rejectNote: string | null;
  plaque: string | null;
};
type Pay = {
  id: number; code: string; paidOn: Date | null; recAt: Date | null; amount: unknown; client: number; bank: number | null; comment: string | null;
  sts: number; doc: string | null; ref: string | null; alloc: string | null; source: string | null;
};

export async function migrateClientInvoices(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const [clients, users, sales, nozzleSales, accounts] = await Promise.all([
    ids.all("tbl_clients"), ids.all("tbl_users"), ids.all("tbl_transaction"), ids.all("tbl_nozzle_trans"), ids.all("tbl_accounts"),
  ]);
  const user = (u: number | null) => (u ? users.get(String(u))?.newId : undefined);

  // ── Terms ────────────────────────────────────────────────────────────────
  for (const c of await readOld<{ id: number; name: string; lim: unknown; limOn: number | null; days: number | null; overdue: number | null; setAt: Date | null }>(tx, `
    SELECT clientId id, client_name name, limitation_amount lim, limitation_status limOn, payment_days days, overduepyt overdue, date_paymentseted setAt
    FROM {old}.tbl_clients WHERE limitation_amount > 0 OR payment_days > 0 OR overduepyt > 0`)) {
    const key = `terms:${c.id}`;
    if (await ids.has("client_terms", key)) { report.existing(); continue; }
    const clientId = clients.get(String(c.id))?.newId;
    if (!clientId) { report.reject("client_terms", c.id, `${c.name}: client not carried over`); continue; }
    const limit = Number(c.lim) > 0 && Number(c.limOn) === 1 ? D(c.lim) : null;
    if (Number(c.lim) > 0 && !limit) report.skips.push({ table: "client_terms", oldId: String(c.id), reason: `NOTE ${c.name}: limit ${c.lim} was not switched on in the old system: not set` });
    await tx.client.update({ where: { id: clientId }, data: {
      creditLimit: limit, paymentDays: Number(c.days) > 0 ? Number(c.days) : null, overdueDays: Number(c.overdue) > 0 ? Number(c.overdue) : null,
      termsSetAt: c.setAt ? utc(c.setAt) : new Date(),
    } });
    await ids.set("client_terms", key, "Client", clientId, "matched");
    report.matched();
  }

  // ── Invoices ─────────────────────────────────────────────────────────────
  const rows = await readOld<Line>(tx, `
    SELECT i.id, i.invoice_code code, i.type, i.client_id client, i.refference_id ref, i.generated_at genAt, i.invoice_date invDate,
      i.amount, i.Discount disc, i.subsidy_amt sub, i.done_by doneBy, i.sts, i.approve_status approve,
      i.verifiedby verifiedBy, i.verified_date verifiedAt, i.verify_comments verifyNote,
      i.approved_by approvedBy, i.approveddaye approvedAt, i.approve_comment approveNote,
      i.rejected_by rejectedBy, i.rejected_date rejectedAt, i.rejected_comment rejectNote,
      ps.Plaque plaque
    FROM {old}.tbl_invoice i LEFT JOIN {old}.tbl_provided_services ps ON i.type = 3 AND ps.pserve_id = i.refference_id
    ORDER BY i.invoice_code, i.id`);
  const groups = new Map<string, Line[]>();
  for (const r of rows) groups.set(r.code, [...(groups.get(r.code) ?? []), r]);

  // The new sales the lines point at, for what the line shows.
  const saleIds = new Set<string>();
  const saleOf = (r: Line) => (r.type === 1 || r.type === 2 ? sales.get(String(r.ref))?.newId : r.type === 4 ? nozzleSales.get(String(r.ref))?.newId : undefined);
  for (const r of rows) { const s = saleOf(r); if (s) saleIds.add(s); }
  const info = new Map<string, { createdAt: Date; product: string; site: string; plate: string | null; card: string | null; quantity: Prisma.Decimal; unitPrice: Prisma.Decimal }>();
  const list = [...saleIds];
  for (let i = 0; i < list.length; i += 5000) {
    for (const s of await tx.generalTransaction.findMany({
      where: { id: { in: list.slice(i, i + 5000) } },
      select: { id: true, createdAt: true, platNumber: true, quantity: true, unitPrice: true, item: { select: { name: true } }, site: { select: { name: true } },
        cardCopy: { select: { card: { select: { cardNumber: true, serialNumber: true } } } } },
    })) {
      info.set(s.id, { createdAt: s.createdAt, product: s.item.name.slice(0, 191), site: s.site.name.slice(0, 191), plate: s.platNumber?.slice(0, 64) ?? null,
        card: (s.cardCopy?.card.cardNumber ?? s.cardCopy?.card.serialNumber ?? null)?.slice(0, 64) ?? null, quantity: s.quantity, unitPrice: s.unitPrice });
    }
  }
  const terms = new Map((await tx.client.findMany({ where: { OR: [{ paymentDays: { not: null } }, { overdueDays: { not: null } }] }, select: { id: true, paymentDays: true, overdueDays: true } })).map((c) => [c.id, c]));
  const claimed = new Map<string, string>(); // sale → the invoice it is on
  const tally = { invoices: 0, lines: 0, unlinked: 0, services: 0, twice: 0 };

  for (const [code, lines] of groups) {
    if (await ids.has("tbl_invoice", code)) { report.existing(); continue; }
    const head = lines[0]!;
    const clientId = clients.get(String(head.client))?.newId;
    if (!clientId) { report.reject("tbl_invoice", code, `client ${head.client} was not carried over (${lines.length} lines)`); continue; }
    const status = head.approve === 2 ? "approved" : head.approve === 3 ? "rejected" : "pending";
    const verified = Boolean(head.verifiedBy);
    const createdAt = head.genAt ? utc(head.genAt) : head.invDate ?? new Date();
    const issuedOn = day(head.invDate ?? createdAt);

    const out = lines.map((r) => {
      const saleId = saleOf(r);
      const s = saleId ? info.get(saleId) : undefined;
      if (r.type === 3) tally.services++;
      else if (!s) tally.unlinked++;
      return {
        id: randomUUID(), kind: (r.type === 1 ? "card" : r.type === 3 ? "service" : "credit") as "card" | "credit" | "service",
        transactionId: s ? saleId! : null, oldServiceId: r.type === 3 ? r.ref : null,
        saleDate: s?.createdAt ?? createdAt, siteName: s?.site ?? null,
        plate: s?.plate ?? clean(r.plaque)?.slice(0, 64) ?? null, card: s?.card ?? null,
        product: s?.product ?? (r.type === 3 ? "Service (old system)" : `Old sale ${r.ref} (not carried over)`),
        quantity: s?.quantity ?? D(0), unitPrice: s?.unitPrice ?? D(0), amount: D(r.amount), discount: D(r.disc), subsidy: D(r.sub),
      };
    });
    const sum = (k: "amount" | "discount" | "subsidy") => out.reduce((t, l) => t.add(l[k]), D(0));
    const dates = out.map((l) => l.saleDate.getTime());
    const t = terms.get(clientId);
    const dueOn = status === "approved" && t?.paymentDays != null ? addDays(issuedOn, t.paymentDays) : null;
    const overdueOn = dueOn && t?.overdueDays != null ? addDays(dueOn, t.overdueDays) : null;
    const decidedAt = status === "approved" ? (head.approvedAt ? utc(head.approvedAt) : createdAt) : status === "rejected" ? (head.rejectedAt ? utc(head.rejectedAt) : createdAt) : null;

    const invoice = await tx.clientInvoice.create({
      data: {
        invoiceNo: code.slice(0, 64), clientId, issuedOn,
        periodFrom: day(new Date(Math.min(...dates) + 2 * 3600_000)), periodTo: day(new Date(Math.max(...dates) + 2 * 3600_000)),
        total: sum("amount"), discount: sum("discount"), subsidy: sum("subsidy"), amountDue: sum("amount").sub(sum("discount")).sub(sum("subsidy")),
        dueOn, overdueOn, status, approvalStep: status === "approved" ? 2 : status === "pending" ? (verified ? 1 : 0) : (verified ? 1 : 0),
        decidedAt, closeReason: status === "rejected" ? note(head.rejectNote) ?? "rejected in the old system" : null,
        note: `Old system invoice ${code}`, createdBy: user(head.doneBy) ?? actor.id, createdAt,
      },
      select: { id: true },
    });
    await tx.clientInvoiceLine.createMany({ data: out.map((l) => ({ ...l, invoiceId: invoice.id })) });

    if (status !== "rejected") {
      const mine: string[] = [];
      for (const l of out) {
        if (!l.transactionId) continue;
        const other = claimed.get(l.transactionId);
        if (other) { tally.twice++; report.skips.push({ table: "tbl_invoice", oldId: code, reason: `NOTE sale on two invoices: kept on ${other}` }); continue; }
        claimed.set(l.transactionId, code);
        mine.push(l.transactionId);
      }
      for (let i = 0; i < mine.length; i += 2000) {
        await tx.generalTransaction.updateMany({ where: { id: { in: mine.slice(i, i + 2000) } }, data: { invoiceId: invoice.id } });
      }
    }

    const decisions: Array<{ step: number; userId: string; decision: "approved" | "rejected"; comment: string | null; at: Date }> = [];
    const v = user(head.verifiedBy), a = user(head.approvedBy), r = user(head.rejectedBy);
    if (verified && v) decisions.push({ step: 1, userId: v, decision: "approved", comment: note(head.verifyNote), at: head.verifiedAt ? utc(head.verifiedAt) : createdAt });
    if (status === "approved" && a) decisions.push({ step: 2, userId: a, decision: "approved", comment: note(head.approveNote), at: decidedAt! });
    if (status === "rejected" && r) decisions.push({ step: verified ? 2 : 1, userId: r, decision: "rejected", comment: note(head.rejectNote), at: decidedAt! });
    if (status === "approved" && !verified) report.skips.push({ table: "tbl_invoice", oldId: code, reason: "NOTE approved before the old system kept Verify/Approve: no signatures shown" });
    for (const d of decisions) {
      await tx.approvalDecision.create({ data: { type: "CLIENT_INVOICE", documentId: invoice.id, step: d.step, stepName: ["Verify", "Approve"][d.step - 1]!,
        decision: d.decision, userId: d.userId, comment: d.comment, viaEmail: false, createdAt: d.at } });
    }
    if (status === "pending") report.skips.push({ table: "tbl_invoice", oldId: code, reason: `NOTE waiting: carries on in the new app at "${verified ? "Approve" : "Verify"}" (${lines.length} lines)` });
    await ids.set("tbl_invoice", code, "ClientInvoice", invoice.id, "created");
    tally.invoices++; tally.lines += out.length;
    report.created();
  }

  // ── Payments ─────────────────────────────────────────────────────────────
  const pays = await readOld<Pay>(tx, `
    SELECT id, invoice_code code, pyt_date paidOn, rec_date recAt, amount, client_id client, bank_id bank, comment, sts,
      supporting_doc doc, payment_ref ref, allocation_type alloc, source_invoice_code source
    FROM {old}.tbl_invopyt ORDER BY COALESCE(pyt_date, DATE(rec_date)), id`);
  const ptally = { payments: 0, toWallet: D(0) };
  for (const p of pays) {
    if (await ids.has("tbl_invopyt", p.id)) { report.existing(); continue; }
    if (Number(p.sts) !== 1) { report.skip("tbl_invopyt", p.id, `payment ${p.amount} on ${p.code} not counted in the old system (sts ${p.sts})`); continue; }
    const clientId = clients.get(String(p.client))?.newId;
    const invoiceId = await ids.get("tbl_invoice", p.code);
    if (!clientId || !invoiceId) { report.reject("tbl_invopyt", p.id, `${!clientId ? `client ${p.client}` : `invoice ${p.code}`} was not carried over`); continue; }
    const inv = await tx.clientInvoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { amountDue: true, paidAmount: true, status: true, invoiceNo: true } });
    const amount = D(p.amount);
    const owed = Prisma.Decimal.max(D(0), D(inv.amountDue).sub(inv.paidAmount));
    const take = inv.status === "approved" ? Prisma.Decimal.min(owed, amount) : D(0);
    if (inv.status !== "approved") report.skips.push({ table: "tbl_invopyt", oldId: String(p.id), reason: `NOTE paid on ${inv.invoiceNo}, which is ${inv.status}: kept as paid beyond the invoices` });
    const fromWallet = (p.alloc ?? "").startsWith("advance");
    const accountId = !fromWallet && p.bank ? accounts.get(String(p.bank))?.newId : undefined;
    const paidOn = day(p.paidOn ?? (p.recAt ? utc(p.recAt) : new Date()));
    const payment = await tx.clientInvoicePayment.create({
      data: {
        paymentNo: `OLD-IP-${p.id}`, clientId, source: fromWallet ? "wallet" : "account",
        accountId: accountId && accountId !== "credit" ? accountId : null,
        amount, toWallet: amount.sub(take), paidOn, reference: clean(p.ref)?.slice(0, 191) ?? null,
        note: [clean(p.comment), p.alloc ? `old allocation: ${p.alloc}` : null, clean(p.source) ? `from ${clean(p.source)}` : null,
          clean(p.doc) ? `old proof file: ${clean(p.doc)}` : null, p.bank && !accountId && !fromWallet ? `old bank ${p.bank} not carried over` : null].filter(Boolean).join(" · ") || null,
        createdBy: actor.id, createdAt: p.recAt ? utc(p.recAt) : paidOn,
        allocations: take.gt(0) ? { create: [{ invoiceId, amount: take, createdAt: p.recAt ? utc(p.recAt) : paidOn }] } : undefined,
      },
      select: { id: true },
    });
    if (take.gt(0)) {
      await tx.clientInvoice.update({ where: { id: invoiceId }, data: { paidAmount: { increment: take }, ...(take.eq(owed) ? { paidAt: p.recAt ? utc(p.recAt) : paidOn } : {}) } });
    }
    ptally.payments++; ptally.toWallet = ptally.toWallet.add(amount.sub(take));
    await ids.set("tbl_invopyt", p.id, "ClientInvoicePayment", payment.id, "created");
    report.created();
  }

  report.skips.unshift({ table: "tbl_invoice", oldId: "summary", reason:
    `${tally.invoices} invoices, ${tally.lines} lines (${tally.services} services kept by old id, ${tally.unlinked} sales not carried over kept as the old figures, `
    + `${tally.twice} sales already on another invoice); ${ptally.payments} payments, ${ptally.toWallet.toFixed(2)} of them beyond what the invoices needed (history: no wallet moved)` });
}
