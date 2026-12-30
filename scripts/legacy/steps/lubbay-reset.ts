/**
 * Top-up only, first in phase 4: LubBay is REPLACED from the old system, not
 * topped up (the user's rule of 2026-12-30). The old system is where LubBay is
 * really kept, so whatever the new database holds — the migrated history and
 * anything typed here since — is emptied, and the steps after this one carry
 * the whole of it over again from the dump being loaded:
 *
 *   lubbay-history (phase 4)   receipts, transfers, sales, counts, batches, stock
 *   bay-services, sale-payments (phase 9)
 *   service-washers, day-signoff, stock-evaluations, invoice-bay-links (phase 10)
 *
 * Kept: the catalogue (items, units) and the prices (Order Pricing, Site
 * Pricing) — settings, not records, and the `prices` step lines them up with
 * the old system already. The only link into LubBay from outside is an invoice
 * line's bay sale: unlinked here, set again by invoice-bay-links.
 *
 * Plain DELETEs inside the step's transaction (no DDL), so a dry run rolls
 * them back with everything else.
 */
import type { IdMap, Report, Tx } from "../context.js";

/** Every LubBay record table, children before parents. */
export const LUBBAY_RECORD_TABLES = [
  "LubBayDayEvent", "LubBayDay",
  "LubBaySaleWasher", "LubBaySalePick", "LubBaySalePayment", "LubBaySaleLine", "LubBaySale",
  "LubBayTransferReturnPick", "LubBayTransferReturnLine", "LubBayTransferReturn",
  "LubBayRequisitionLine", "LubBayRequisition",
  "LubBayTransferPick", "LubBayTransferLine", "LubBayTransfer",
  "LubBayCountLine", "LubBayCount", "LubBayAdjustment",
  "LubBayStockMove", "LubBaySiteStock", "LubBayBatch",
  "LubBayPoPayment", "LubBayReceiptLine", "LubBayReceipt",
] as const;

/** What the id map remembers of LubBay records; prices (tbl_item_price) are not among them. */
const MAPPED = ["lubbay_history", "watermark:lubbay", "tbl_provided_services", "bay_sale_payment", "tbl_evaluation_stock"];

export async function resetLubBay(tx: Tx, ids: IdMap, report: Report) {
  const counts: string[] = [];
  // The one link from outside: invoice lines naming the bay sale they bill. Every such line is a
  // migrated one ("Old sale N", or a service), and invoice-bay-links sets it again after the replay.
  const unlinked = await tx.clientInvoiceLine.updateMany({ where: { baySaleId: { not: null } }, data: { baySaleId: null } });
  if (unlinked.count) counts.push(`invoice lines unlinked ${unlinked.count}`);
  // Requisitions, transfers and batches point at one another both ways, so the
  // checks are off for the emptying alone, then back on; every table in the set
  // is emptied, so nothing is left pointing at a row that is gone.
  await tx.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 0");
  try {
    for (const table of LUBBAY_RECORD_TABLES) {
      const n = Number(await tx.$executeRawUnsafe(`DELETE FROM \`${table}\``));
      if (n) counts.push(`${table} ${n}`);
    }
  } finally {
    await tx.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 1");
  }
  const forgotten: string[] = [];
  for (const oldTable of MAPPED) {
    const n = await ids.forget(oldTable);
    if (n) forgotten.push(`${oldTable} ${n}`);
  }
  report.skips.push({ table: "lubbay", oldId: "emptied", reason: counts.join(", ") || "nothing" });
  report.skips.push({ table: "legacy_id_map", oldId: "forgotten", reason: forgotten.join(", ") || "nothing" });
  report.existing();
}
