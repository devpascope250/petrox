/**
 * Out of System › Set alerts: the old minimum per pack (tbl_item_assign.iMin)
 * → ItemUnit.minStock, through the pack the assignment became. A pack whose item
 * was not carried over is listed. Never overwrites a minimum set since.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { readOld, type IdMap, type Report, type Tx } from "../context.js";

export async function migrateMinStock(tx: Tx, ids: IdMap, report: Report) {
  const rows = await readOld<{ id: number; min: number }>(tx, "SELECT assign_id id, iMin min FROM {old}.tbl_item_assign WHERE iMin > 0 ORDER BY assign_id");
  for (const r of rows) {
    const itemUnitId = await ids.get("tbl_item_assign", r.id);
    if (!itemUnitId) { report.skip("tbl_item_assign", r.id, `minimum ${r.min}: its pack was not carried over`); continue; }
    const pack = await tx.itemUnit.findUnique({ where: { id: itemUnitId }, select: { minStock: true } });
    if (!pack) { report.skip("tbl_item_assign", r.id, `minimum ${r.min}: its pack is gone`); continue; }
    if (pack.minStock !== null) { report.existing(); continue; }
    await tx.itemUnit.update({ where: { id: itemUnitId }, data: { minStock: new Prisma.Decimal(r.min).toDecimalPlaces(2) } });
    report.created();
  }
}
