/**
 * Fuel subsidy rates in force → Subsidy.
 *
 * tbl_product_subsidy holds a rate per product; only fuel is subsidised (the
 * other rows were seeded for every product and carry the fuel rate). The
 * latest active rate of each fuel becomes a Subsidy for every site, from its
 * old effective date with no end (31 Dec 2099), unless that fuel already has
 * an active subsidy in the new system.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

export async function migrateSubsidies(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const rows = await readOld<{ subsidy_id: number; assign_id: number; subsidy_rate: number; effective_from: Date; note: string | null }>(tx, `
    SELECT s.subsidy_id, s.assign_id, s.subsidy_rate, s.effective_from, s.note
    FROM {old}.tbl_product_subsidy s
    JOIN {old}.tbl_item_assign a ON a.assign_id = s.assign_id JOIN {old}.tbl_ucateg uc ON uc.ucateg_id = a.catg_id
    JOIN {old}.tbl_categories c ON c.catg_id = uc.categ_id JOIN {old}.tbl_items i ON i.item_id = c.itm_id
    WHERE s.status = 1 AND i.class_item = 1 ORDER BY s.effective_from DESC, s.subsidy_id DESC`);
  const done = new Set<string>();
  for (const s of rows) {
    const table = "tbl_product_subsidy";
    if (await ids.has(table, s.subsidy_id)) { report.existing(); continue; }
    const unitId = await ids.get("tbl_item_assign", s.assign_id);
    const unit = unitId ? await tx.itemUnit.findUnique({ where: { id: unitId }, select: { itemId: true, item: { select: { name: true } } } }) : null;
    if (!unit) { report.reject(table, s.subsidy_id, `product ${s.assign_id} was not carried over`); continue; }
    if (done.has(unit.itemId)) { report.skip(table, s.subsidy_id, "an older rate for the same fuel"); continue; }
    done.add(unit.itemId);
    const current = await tx.subsidy.findFirst({ where: { itemId: unit.itemId, status: "active" }, select: { id: true, rate: true } });
    if (current) {
      await ids.set(table, s.subsidy_id, "Subsidy", current.id, "matched");
      report.matched();
      if (Number(current.rate) !== Number(s.subsidy_rate)) report.skips.push({ table, oldId: String(s.subsidy_id), reason: `KEPT ${unit.item.name} at ${current.rate}; the old system says ${s.subsidy_rate}` });
      continue;
    }
    const made = await tx.subsidy.create({
      data: { itemId: unit.itemId, rate: new Prisma.Decimal(s.subsidy_rate), from: new Date(s.effective_from), to: new Date("2099-12-31T00:00:00.000Z"),
        note: "From the old system", createdBy: actor.id },
      select: { id: true },
    });
    await ids.set(table, s.subsidy_id, "Subsidy", made.id, "created");
    report.created();
  }
}
