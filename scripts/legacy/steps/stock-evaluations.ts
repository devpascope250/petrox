/**
 * Stock Evaluation (old tbl_evaluation_stock) → LubBayCount, one per site and day.
 *
 * Old row: the pack (agn_id), the books (old_qty), what was counted (new_qty),
 * the EBM (ebm_qty) and a comment; quantities in litres/pieces as recorded,
 * which is the new count's measure too (no conversion).
 * done_sts 2 = applied by the higher level → approved; 1 = typed by the site
 * and never applied → cancelled, with that said, so it is kept as a record
 * without blocking a new count there or moving today's stock. Carrying it over
 * never touches stock: the stock history already stands as the old system left it.
 * One line per pack: the old sheet repeated a pack under several assignments.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { nextDocumentNumber } from "../../../src/shared/numbering/document-number.js";
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

type Old = { id: number; site: number; pack: number; old: unknown; counted: string | null; ebm: string | null; day: Date; at: Date; comment: string | null; status: number; done: number | null; user: number };

const num = (v: unknown) => {
  const n = Number(String(v ?? "").trim().replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

export async function migrateStockEvaluations(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const rows = await readOld<Old>(tx, `
    SELECT evl_id id, ste_id site, agn_id pack, old_qty old, new_qty counted, ebm_qty ebm, evl_date day, rec_date at, comment, ev_sts status, done_sts done, user_id user
    FROM {old}.tbl_evaluation_stock ORDER BY ste_id, evl_date, evl_id`);
  const groups = new Map<string, Old[]>();
  for (const r of rows) {
    const key = `${r.site}|${r.day.toISOString().slice(0, 10)}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const [key, list] of groups) {
    if (await ids.has("tbl_evaluation_stock", key)) { report.existing(); continue; }
    const [oldSite, day] = key.split("|");
    const siteId = await ids.get("tbl_sites", oldSite);
    if (!siteId) { report.skip("tbl_evaluation_stock", key, `site ${oldSite} was not carried over`); continue; }
    const central = siteId === "central";
    const lines = new Map<string, { itemId: string; itemUnitId: string; theory: Prisma.Decimal; physical: Prisma.Decimal; ebm: Prisma.Decimal | null; comment: string | null }>();
    let repeated = 0;
    for (const r of list) {
      if (Number(r.status) !== 1) continue;
      const itemUnitId = await ids.get("tbl_item_assign", r.pack);
      const unit = itemUnitId ? await tx.itemUnit.findUnique({ where: { id: itemUnitId }, select: { id: true, itemId: true } }) : null;
      if (!unit) { report.skip("tbl_evaluation_stock", r.id, `pack ${r.pack} was not carried over`); continue; }
      if (lines.has(unit.id)) { repeated++; continue; }
      const theory = num(r.old) ?? 0, physical = num(r.counted), ebm = num(r.ebm);
      if (physical === null) { report.skip("tbl_evaluation_stock", r.id, `counted "${r.counted}" is not a number`); continue; }
      lines.set(unit.id, {
        itemId: unit.itemId, itemUnitId: unit.id, theory: new Prisma.Decimal(theory).toDecimalPlaces(2), physical: new Prisma.Decimal(physical).toDecimalPlaces(2),
        ebm: ebm === null ? null : new Prisma.Decimal(ebm).toDecimalPlaces(2), comment: r.comment?.trim() || null,
      });
    }
    if (!lines.size) { report.skip("tbl_evaluation_stock", key, "no line could be carried over"); continue; }
    const applied = list.some((r) => Number(r.done) === 2);
    const by = (await ids.get("tbl_users", list[0].user)) ?? actor.id;
    const at = list[0].at;
    const id = randomUUID();
    const countNo = await nextDocumentNumber(tx, { name: "lubbay-count", period: day.slice(0, 4), prefix: "SE" });
    await tx.lubBayCount.create({
      data: {
        id, countNo, level: central ? "central" : "site", siteId: central ? null : siteId, countDate: new Date(`${day}T00:00:00Z`),
        note: "From the old system's Stock Evaluation", createdBy: by, createdAt: at,
        ...(applied
          ? { status: "approved", approvedBy: by, approvedAt: at }
          : { status: "cancelled", cancelledBy: actor.id, cancelledAt: at, cancelReason: "Counted at the site in the old system and never applied there: kept as a record, stock not moved" }),
        lines: { create: [...lines.values()] },
      },
    });
    await ids.set("tbl_evaluation_stock", key, "LubBayCount", id, "created");
    report.created();
    report.skips.push({ table: "tbl_evaluation_stock", oldId: key, reason:
      `${countNo}: ${lines.size} packs (${[...lines.values()].filter((l) => !l.physical.equals(l.theory)).length} differ), ${applied ? "applied there: approved" : "never applied there: kept as cancelled"}${repeated ? `; ${repeated} repeated packs merged` : ""}` });
  }
}
