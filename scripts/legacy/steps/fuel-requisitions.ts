/**
 * Fuel requisitions (phase 6): what a station asked head office for, into the
 * Requisitions page that already exists. One old `req_code` is one requisition;
 * each of its rows (one per product) is a line. The number is kept as it was.
 *
 *   status 1 (waiting)  → submitted, at the step it reached: carries on in the new
 *                         app (Review → Verify → Approve → Finalize)
 *   status 6 (rejected) → rejected, with who, when and why
 *   status 5 (approved) → its four signatures, then closed as delivered: the fuel
 *                         went out under the old system's fuel order of the same
 *                         code. Closed so it holds no stock — an accepted
 *                         requisition is a promise on cleared stock.
 *
 * The old system did not record who asked: the requester is the migration
 * user and the trail says so. Signatures become ApprovalDecision rows at the
 * old times; comments of "-" or "*" are no comment.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { clean, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const utc = (d: Date) => new Date(d.getTime() - 2 * 3600_000);
const STEPS = ["Review", "Verify", "Approve", "Finalize"] as const;
const note = (v: string | null) => { const c = clean(v); return c && !/^[-*.\s]+$/.test(c) ? c : null; };

type Row = {
  req_id: number; req_code: string; assign_id: number; request_qty: unknown; site_id: number; req_date: Date | null; status: number;
  created_at: Date; review_by: number | null; review_at: Date | null; verified_by: number | null; verified_at: Date | null;
  approved_by: number | null; approved_at: Date | null; final_approval_by: number | null; final_approval_at: Date | null;
  rejected_by: number | null; rejected_at: Date | null; rejection_reason: string | null;
  review_comments: string | null; verified_comments: string | null; approved_comments: string | null; final_approval_comments: string | null;
  qty_dispatched: unknown;
};

export async function migrateFuelRequisitions(tx: Tx, ids: IdMap, report: Report) {
  const table = "requisitions";
  const actor = await migrationActor(tx);
  const units = await ids.all("tbl_item_assign");
  const rows = await readOld<Row>(tx, `SELECT * FROM {old}.requisitions ORDER BY req_code, req_id`);
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(r.req_code, [...(groups.get(r.req_code) ?? []), r]);

  for (const [code, lines] of groups) {
    const key = code;
    if (await ids.has(table, key)) { report.existing(); continue; }
    const head = lines[0]!;
    const siteId = await ids.get("tbl_sites", head.site_id);
    if (!siteId) { for (const l of lines) report.reject(table, l.req_id, `${code}: old site ${head.site_id} was not carried over`); continue; }

    const items: Array<{ itemId: string; quantity: Prisma.Decimal }> = [];
    let missing = false;
    for (const l of lines) {
      const unit = units.get(String(l.assign_id));
      const iu = unit ? await tx.itemUnit.findUnique({ where: { id: unit.newId }, select: { itemId: true } }) : null;
      if (!iu) { report.reject(table, l.req_id, `${code}: product ${l.assign_id} was not carried over`); missing = true; continue; }
      items.push({ itemId: iu.itemId, quantity: new Prisma.Decimal(String(l.request_qty)).mul(unit!.factor).toDecimalPlaces(2) });
    }
    if (missing) continue;

    const user = async (u: number | null) => (u ? await ids.get("tbl_users", u) : undefined);
    const createdAt = utc(head.created_at);
    const signed: Array<{ step: number; userId: string; at: Date; comment: string | null }> = [];
    const by = [head.review_by, head.verified_by, head.approved_by, head.final_approval_by];
    const at = [head.review_at, head.verified_at, head.approved_at, head.final_approval_at];
    const said = [head.review_comments, head.verified_comments, head.approved_comments, head.final_approval_comments];
    for (let i = 0; i < 4; i++) {
      const userId = await user(by[i]);
      if (!by[i]) break;
      if (!userId) { report.skips.push({ table, oldId: code, reason: `NOTE ${STEPS[i]} was signed by old user ${by[i]}, not carried over: the signature is not shown` }); continue; }
      signed.push({ step: i + 1, userId, at: at[i] ? utc(at[i]!) : createdAt, comment: note(said[i]) });
    }

    const status = head.status === 5 ? "delivered" : head.status === 6 ? "rejected" : "submitted";
    if (head.status !== 1 && head.status !== 5 && head.status !== 6) { for (const l of lines) report.reject(table, l.req_id, `${code}: unknown old status ${head.status}`); continue; }
    const approvalStep = status === "delivered" ? 4 : signed.length;
    const rejectedBy = status === "rejected" ? await user(head.rejected_by) : undefined;
    const final = signed.find((s) => s.step === 4);
    const decidedAt = status === "delivered" ? final?.at ?? createdAt : status === "rejected" ? (head.rejected_at ? utc(head.rejected_at) : createdAt) : null;
    const dispatched = lines.reduce((s, l) => s + Number(l.qty_dispatched ?? 0), 0);

    const req = await tx.requisition.create({
      data: {
        requisitionNo: code, siteId, requestedBy: actor.id, step: status, approvalStep,
        // The old req_date is a plain day; without one, the Kigali day it was typed.
        requisitionDate: head.req_date ? new Date(`${head.req_date.toISOString().slice(0, 10)}T00:00:00.000Z`) : new Date(`${new Date(createdAt.getTime() + 2 * 3_600_000).toISOString().slice(0, 10)}T00:00:00.000Z`),
        reason: `Raised in the old system for ${head.req_date ? head.req_date.toISOString().slice(0, 10) : "—"}; it did not record who asked.`,
        decidedBy: status === "delivered" ? final?.userId ?? actor.id : status === "rejected" ? rejectedBy ?? actor.id : null,
        decidedAt, createdAt,
        lines: { create: items.map((i) => ({ itemId: i.itemId, quantity: i.quantity, approvedQuantity: status === "delivered" ? i.quantity : null, createdAt })) },
      },
      select: { id: true },
    });

    const timeline: Array<{ step: "submitted" | "accepted" | "delivered" | "rejected"; changedBy: string; comment: string | null; createdAt: Date }> = [
      { step: "submitted", changedBy: actor.id, comment: `Raised in the old system (${code}).`, createdAt },
    ];
    if (status === "delivered") {
      timeline.push({ step: "accepted", changedBy: final?.userId ?? actor.id, comment: null, createdAt: decidedAt! });
      timeline.push({ step: "delivered", changedBy: actor.id, createdAt: decidedAt!, comment:
        `Closed at migration: the fuel went out under the old system's fuel order ${code}${dispatched > 0 ? ` (${dispatched} L recorded as dispatched there)` : ""}. Holds no stock here.` });
    }
    if (status === "rejected") timeline.push({ step: "rejected", changedBy: rejectedBy ?? actor.id, comment: note(head.rejection_reason) ?? "rejected in the old system", createdAt: decidedAt! });
    await tx.requisitionTimeline.createMany({ data: timeline.map((t) => ({ ...t, requisitionId: req.id })) });

    const decisions = signed.map((s) => ({ ...s, decision: "approved" as const }));
    if (status === "rejected") decisions.push({ step: signed.length + 1, userId: rejectedBy ?? actor.id, at: decidedAt!, comment: note(head.rejection_reason), decision: "rejected" as never });
    for (const d of decisions) {
      await tx.approvalDecision.create({ data: { type: "FUEL_REQUISITION", documentId: req.id, step: d.step, stepName: STEPS[d.step - 1]!,
        decision: d.decision, userId: d.userId, comment: d.comment, viaEmail: false, createdAt: d.at } });
    }

    await ids.set(table, key, "Requisition", req.id, "created");
    if (status === "submitted") report.skips.push({ table, oldId: code, reason: `NOTE waiting: carries on in the new app at "${STEPS[approvalStep]}" (${lines.map((l) => `${l.request_qty} L`).join(" + ")})` });
    report.created();
  }
}
