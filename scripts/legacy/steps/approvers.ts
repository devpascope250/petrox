/**
 * Approvers (phase 6): names, for each step of wallet deposits, fuel
 * requisitions and client invoices (one signature per invoice, not per line), the people who really signed that step in the old system —
 * so approvals carry on the day after the switch. Suggested, then reviewed on
 * the Approvals page (decided with the user 2026-12-11).
 *
 *   named:  signed that step at least MIN_SIGNED times in the last MONTHS months
 *           (counted back from the latest signature in the export), and active
 *           in the new app
 *   email:  on for those who used the old emailed approval links
 *   listed: everyone else who ever signed a step, with why they were left out
 *
 * Never removes or switches off an approver; one already named is left as is.
 */
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const MONTHS = 6;
const MIN_SIGNED = 5;

type Signer = { kind: "WALLET_DEPOSIT" | "FUEL_REQUISITION" | "CLIENT_INVOICE"; step: number; u: number; name: string; n: number; recent: number; last: Date; emails: number };

export async function migrateApprovers(tx: Tx, ids: IdMap, report: Report) {
  const table = "approvers";
  const actor = await migrationActor(tx);
  const [{ latest }] = await readOld<{ latest: Date }>(tx, `
    SELECT GREATEST(
      COALESCE((SELECT MAX(date_created) FROM {old}.tbl_card_payment WHERE Primary_Approval_by > 0), '2000-01-01'),
      COALESCE((SELECT MAX(review_at) FROM {old}.requisitions WHERE review_by > 0), '2000-01-01')) latest`);
  const since = new Date(latest);
  since.setUTCMonth(since.getUTCMonth() - MONTHS);

  const signers = await readOld<Signer>(tx, `
    SELECT x.kind, x.step, x.u, ANY_VALUE(TRIM(CONCAT_WS(' ', u.f_name, u.l_name))) name, COUNT(*) n,
           SUM(x.at >= ?) recent, MAX(x.at) last,
           ANY_VALUE((SELECT COUNT(*) FROM {old}.tbl_approval_tokens_used t WHERE t.user_id = x.u)) emails
    FROM (
      SELECT 'WALLET_DEPOSIT' kind, 1 step, Primary_Approval_by u, date_created at FROM {old}.tbl_card_payment WHERE Primary_Approval_by > 0
      UNION ALL SELECT 'WALLET_DEPOSIT', 2, Secondary_Approval_by, date_created FROM {old}.tbl_card_payment WHERE Secondary_Approval_by > 0
      UNION ALL SELECT 'WALLET_DEPOSIT', 3, Final_Approval_by, date_created FROM {old}.tbl_card_payment WHERE Final_Approval_by > 0
      UNION ALL SELECT 'FUEL_REQUISITION', 1, review_by, review_at FROM {old}.requisitions WHERE review_by > 0
      UNION ALL SELECT 'FUEL_REQUISITION', 2, verified_by, verified_at FROM {old}.requisitions WHERE verified_by > 0
      UNION ALL SELECT 'FUEL_REQUISITION', 3, approved_by, approved_at FROM {old}.requisitions WHERE approved_by > 0
      UNION ALL SELECT 'FUEL_REQUISITION', 4, final_approval_by, final_approval_at FROM {old}.requisitions WHERE final_approval_by > 0
      UNION ALL SELECT 'CLIENT_INVOICE', 1, verifiedby, MIN(verified_date) FROM {old}.tbl_invoice WHERE verifiedby > 0 GROUP BY invoice_code, verifiedby
      UNION ALL SELECT 'CLIENT_INVOICE', 2, approved_by, MIN(approveddaye) FROM {old}.tbl_invoice WHERE approved_by > 0 GROUP BY invoice_code, approved_by
    ) x JOIN {old}.tbl_users u ON u.acc_id = x.u
    GROUP BY x.kind, x.step, x.u ORDER BY x.kind, x.step, n DESC`, since);

  for (const raw of signers) {
    const s = { ...raw, step: Number(raw.step), u: Number(raw.u), n: Number(raw.n) };
    const key = `${s.kind}:${s.step}:${s.u}`;
    const what = `${s.name}, ${s.kind === "WALLET_DEPOSIT" ? "wallet deposits" : s.kind === "CLIENT_INVOICE" ? "client invoices" : "fuel requisitions"} step ${s.step}: signed ${s.n} (${Number(s.recent)} since ${since.toISOString().slice(0, 10)}), last ${new Date(s.last).toISOString().slice(0, 10)}`;
    if (await ids.has(table, key)) { report.existing(); continue; }
    if (Number(s.recent) < MIN_SIGNED) { report.skip(table, key, `${what}: not named — fewer than ${MIN_SIGNED} signatures in the last ${MONTHS} months`); continue; }
    const userId = await ids.get("tbl_users", s.u);
    const user = userId ? await tx.user.findUnique({ where: { id: userId }, select: { id: true, isActive: true } }) : null;
    if (!user?.isActive) { report.skip(table, key, `${what}: not named — ${user ? "inactive" : "not carried over"} in the new app`); continue; }
    const had = await tx.moduleApprover.findUnique({ where: { userId_type_step: { userId: user.id, type: s.kind, step: s.step } } });
    if (had) { await ids.set(table, key, "ModuleApprover", had.id, "matched"); report.matched(); continue; }
    const row = await tx.moduleApprover.create({
      data: { userId: user.id, type: s.kind, step: s.step, receiveEmail: Number(s.emails) > 0, createdBy: actor.id }, select: { id: true },
    });
    await ids.set(table, key, "ModuleApprover", row.id, "created");
    report.skips.push({ table, oldId: key, reason: `NOTE named: ${what}${Number(s.emails) > 0 ? " · email on (used the old email links)" : ""}` });
    report.created();
  }
}
