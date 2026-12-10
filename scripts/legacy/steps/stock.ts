/**
 * Shop / LubBay stock on hand → the new ledger, as of the cut-over day.
 *
 * The old balance is tbl_item_stock summed per product and place (several
 * rows each — one per order). Fuel is not here: it is in the tanks (fuel step).
 * In the new system a site gets stock only from central, so the balance is
 * written the way the app writes it:
 *   1. one opening-stock receipt (OS-…), delivered, holding everything that was
 *      anywhere — a batch per unit, at its Order Pricing cost;
 *   2. per site, one transfer (TO-…), approved and received, carrying that
 *      site's share out of those batches.
 * Same picks, moves, batch balances and site stock as a real one, so every
 * report adds up. Old quantities become new ones × the item's factor
 * (litres → cartons), rounded to the hundredth the ledger keeps.
 *
 * Done once, on the cut-over day: a balance is a moment, so running it again
 * adds nothing — to redo it, cancel the transfers and the receipt first.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { currentPeriod, nextDocumentNumber } from "../../../src/shared/numbering/document-number.js";
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";
import { CENTRAL } from "./sites.js";

const D = (n: number | string) => new Prisma.Decimal(n);
const FUEL_CLASS = 1;
const DONE = { table: "opening_stock", id: "receipt" };

function cutoverDay() {
  const day = process.env.LEGACY_CUTOVER_DATE ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`LEGACY_CUTOVER_DATE must look like 2026-12-31, got "${day}"`);
  return new Date(`${day}T00:00:00.000Z`);
}

export async function migrateStock(tx: Tx, ids: IdMap, report: Report) {
  if (await ids.has(DONE.table, DONE.id)) { report.existing(); return; }
  const actor = await migrationActor(tx);
  const day = cutoverDay();
  const packs = await ids.all("tbl_item_assign");

  const balances = await readOld<{ iassign_id: number; isite_id: number; quantity: number; class_id: number | null }>(tx, `
    SELECT s.iassign_id, s.isite_id, SUM(s.iquantity) quantity, i.class_item class_id
    FROM {old}.tbl_item_stock s
    LEFT JOIN {old}.tbl_item_assign a ON a.assign_id = s.iassign_id
    LEFT JOIN {old}.tbl_ucateg uc ON uc.ucateg_id = a.catg_id
    LEFT JOIN {old}.tbl_categories c ON c.catg_id = uc.categ_id
    LEFT JOIN {old}.tbl_items i ON i.item_id = c.itm_id
    GROUP BY s.iassign_id, s.isite_id, i.class_item
    HAVING ABS(SUM(s.iquantity)) > 0.0001`);

  // place ("central" or a site id) → item unit → quantity in that unit
  const held = new Map<string, Map<string, Prisma.Decimal>>();
  let rounding = 0;
  for (const b of balances) {
    const table = "tbl_item_stock", oldId = `${b.iassign_id}@${b.isite_id}`, q = Number(b.quantity);
    if (b.class_id === FUEL_CLASS) { report.skip(table, oldId, "fuel: carried over as tank levels"); continue; }
    const pack = packs.get(String(b.iassign_id));
    if (!pack) { report.reject(table, oldId, `${q} on hand, but its product was not carried over (items.csv says skip)`); continue; }
    const place = await ids.get("tbl_sites", b.isite_id);
    if (!place) { report.reject(table, oldId, `${q} on hand at old site ${b.isite_id}, which was not carried over`); continue; }
    if (q < 0) { report.reject(table, oldId, `negative balance ${q}: more was sold than was there — correct it after the switch with a count`); continue; }
    const exact = q * pack.factor;
    const kept = Math.round(exact * 100) / 100;
    rounding += Math.abs(kept - exact);
    if (kept <= 0) { report.skip(table, oldId, `${q} old = ${exact} in the new unit, under 0.01`); continue; }
    const units = held.get(place) ?? new Map<string, Prisma.Decimal>();
    units.set(pack.newId, (units.get(pack.newId) ?? D(0)).add(D(kept)));
    held.set(place, units);
    report.created();
  }
  if (!held.size) return;

  // ── 1. Everything, into central, as opening stock ──
  const totals = new Map<string, Prisma.Decimal>();
  for (const units of held.values()) for (const [unit, q] of units) totals.set(unit, (totals.get(unit) ?? D(0)).add(q));
  const units = new Map((await tx.itemUnit.findMany({ where: { id: { in: [...totals.keys()] } }, select: { id: true, itemId: true, factorialValue: true } })).map((u) => [u.id, u]));
  const costs = new Map((await tx.lubBayOrderPrice.findMany({ where: { itemUnitId: { in: [...totals.keys()] }, status: "active" }, orderBy: { createdAt: "asc" }, select: { itemUnitId: true, price: true } }))
    .map((p) => [p.itemUnitId, p.price]));

  const receiptNo = await nextDocumentNumber(tx, { name: "lubbay-opening", period: currentPeriod(day), prefix: "OS" });
  const receipt = await tx.lubBayReceipt.create({
    data: {
      receiptNo, type: "opening", receivedDate: day, status: "delivered", reference: "OLD SYSTEM",
      note: "Stock on hand in the old system (central and every site) on the day of the switch.",
      createdBy: actor.id, approvedBy: actor.id, approvedAt: day, deliveredBy: actor.id, deliveredAt: day, createdAt: day,
    },
    select: { id: true },
  });
  const batchOf = new Map<string, string>();
  for (const [unitId, quantity] of totals) {
    const unit = units.get(unitId)!;
    const cost = costs.get(unitId) ?? null;
    const line = await tx.lubBayReceiptLine.create({
      data: { receiptId: receipt.id, itemId: unit.itemId, itemUnitId: unitId, quantity, factor: unit.factorialValue,
        baseQuantity: quantity.mul(unit.factorialValue), unitPrice: cost, unitCost: cost },
      select: { id: true },
    });
    const batch = await tx.lubBayBatch.create({
      data: { itemId: unit.itemId, itemUnitId: unitId, receiptLineId: line.id, unitCost: cost, received: quantity, onHand: quantity, reference: receiptNo, createdAt: day },
      select: { id: true },
    });
    batchOf.set(unitId, batch.id);
    await tx.lubBayStockMove.create({
      data: { level: "central", itemId: unit.itemId, batchId: batch.id, kind: "receipt", quantity, receiptId: receipt.id, createdBy: actor.id, createdAt: day },
    });
  }
  await ids.set(DONE.table, DONE.id, "LubBayReceipt", receipt.id, "created");

  // ── 2. Each site's share, sent and received ──
  for (const [place, siteUnits] of held) {
    if (place === CENTRAL) continue;
    const transferNo = await nextDocumentNumber(tx, { name: "lubbay-transfer", period: currentPeriod(day), prefix: "TO" });
    const transfer = await tx.lubBayTransfer.create({
      data: {
        transferNo, siteId: place, status: "received", note: `Opening stock from the old system (${receiptNo}).`,
        createdBy: actor.id, approvedBy: actor.id, approvedAt: day, receivedBy: actor.id, receivedAt: day, createdAt: day,
      },
      select: { id: true },
    });
    for (const [unitId, quantity] of siteUnits) {
      const unit = units.get(unitId)!;
      const batchId = batchOf.get(unitId)!;
      await tx.lubBayTransferLine.create({
        data: {
          transferId: transfer.id, itemId: unit.itemId, itemUnitId: unitId, quantity, factor: unit.factorialValue,
          baseQuantity: quantity.mul(unit.factorialValue), receivedQuantity: quantity,
          picks: { create: { batchId, quantity, received: quantity } },
        },
      });
      await tx.lubBayBatch.update({ where: { id: batchId }, data: { onHand: { decrement: quantity } } });
      await tx.lubBayStockMove.create({
        data: { level: "central", itemId: unit.itemId, batchId, kind: "transferOut", quantity: quantity.negated(), transferId: transfer.id, createdBy: actor.id, createdAt: day },
      });
      await tx.lubBayStockMove.create({
        data: { level: "site", siteId: place, itemId: unit.itemId, batchId, kind: "transferIn", quantity, transferId: transfer.id, createdBy: actor.id, createdAt: day },
      });
      await tx.lubBaySiteStock.upsert({
        where: { siteId_batchId: { siteId: place, batchId } },
        create: { siteId: place, batchId, itemId: unit.itemId, quantity },
        update: { quantity: { increment: quantity } },
      });
      // A site holding an item sells it: future transfers check this list.
      await tx.siteItem.upsert({ where: { siteId_itemId: { siteId: place, itemId: unit.itemId } }, create: { siteId: place, itemId: unit.itemId, createdBy: actor.id }, update: {} });
    }
    await ids.set(DONE.table, `site:${place}`, "LubBayTransfer", transfer.id, "created");
  }
  if (rounding > 0) report.skips.push({ table: "tbl_item_stock", oldId: "*", reason: `rounding to 0.01 of the new unit moved ${Math.round(rounding * 1000) / 1000} units in total` });
}
