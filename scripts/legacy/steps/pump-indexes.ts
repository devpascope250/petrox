/**
 * Pump index readings (phase 6): every old reading (tbl_pumpIndex) → PumpIndex,
 * so each nozzle's chain continues in the new app from where the old one
 * stopped, and the readings can be set against the dips and the sales.
 *
 *   nozzle, site shift  → id map;  pump, item: the new nozzle's pump and tank product
 *   updated_at          → dateOn (the working day the reading is for)
 *   acc_id              → attendant and createdBy (98% were pump attendants)
 *   start/end_index     → as read, three decimals, never rounded
 *   selling_price       → sellingPrice
 * Old readings were never approved; they are history, so they come in approved
 * by the migration (frozen, as an approved reading is) at the time they were typed.
 *
 * One reading per nozzle, shift and day: where the old system has two, the one
 * that moved the meter more is kept (the first, when equal); the other is listed.
 * A reading that does not open where the one before it closed is kept as read
 * and listed, with the gap.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { LEGACY_DB, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const KIGALI_HOURS = 2;
const utc = (d: Date) => new Date(d.getTime() - KIGALI_HOURS * 3600_000);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

type Old = {
  pumpIndex: number; nozzle_id: number; shiftsiteId: number; start_index: string; end_index: string;
  selling_price: string | null; acc_id: number; date_created: Date; updated_at: Date | null;
};

export async function migratePumpIndexes(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_pumpIndex";
  const actor = await migrationActor(tx);
  const rows = await readOld<Old>(tx, `
    SELECT pumpIndex, nozzle_id, shiftsiteId, CAST(start_index AS CHAR) start_index, CAST(end_index AS CHAR) end_index,
           CAST(selling_price AS CHAR) selling_price, acc_id, date_created, updated_at
    FROM {old}.tbl_pumpIndex ORDER BY nozzle_id, updated_at, shiftsiteId, pumpIndex`);

  const nozzles = new Map((await tx.tblNozzle.findMany({ select: { id: true, pumpId: true, cuve: { select: { itemId: true } } } })).map((n) => [n.id, n]));
  const shiftSites = new Map((await tx.tblShiftSite.findMany({ select: { id: true, siteId: true } })).map((s) => [s.id, s.siteId]));
  const dayOf = (r: Old) => (r.updated_at ? ymd(r.updated_at) : ymd(utc(r.date_created)));
  const moved = (r: Old) => new Prisma.Decimal(r.end_index).minus(r.start_index);

  // One per nozzle, shift and day.
  const keep = new Map<string, Old>();
  for (const r of rows) {
    const key = `${r.nozzle_id}|${r.shiftsiteId}|${dayOf(r)}`;
    const held = keep.get(key);
    if (!held) { keep.set(key, r); continue; }
    const [winner, loser] = moved(r).greaterThan(moved(held)) ? [r, held] : [held, r];
    keep.set(key, winner);
    report.skip(table, loser.pumpIndex, `second reading for nozzle ${r.nozzle_id}, shift ${r.shiftsiteId}, ${dayOf(r)} (${loser.start_index}→${loser.end_index}); kept reading ${winner.pumpIndex} (${winner.start_index}→${winner.end_index})`);
  }

  const data: Prisma.PumpIndexCreateManyInput[] = [];
  const mapRows: Array<[number, string]> = [];
  const last = new Map<number, Old>();
  for (const r of [...keep.values()].sort((a, b) => a.nozzle_id - b.nozzle_id || dayOf(a).localeCompare(dayOf(b)) || a.shiftsiteId - b.shiftsiteId || a.pumpIndex - b.pumpIndex)) {
    const before = last.get(r.nozzle_id);
    last.set(r.nozzle_id, r);
    if (await ids.has(table, r.pumpIndex)) { report.existing(); continue; }
    const [nozzleId, shiftSiteId, attendantId] = await Promise.all([
      ids.get("tbl_nozzle", r.nozzle_id), ids.get("tbl_shift_site", r.shiftsiteId), ids.get("tbl_users", r.acc_id),
    ]);
    const nozzle = nozzleId ? nozzles.get(nozzleId) : undefined;
    const siteId = shiftSiteId ? shiftSites.get(shiftSiteId) : undefined;
    if (!nozzle) { report.reject(table, r.pumpIndex, `nozzle ${r.nozzle_id} was not carried over`); continue; }
    if (!siteId || !shiftSiteId) { report.reject(table, r.pumpIndex, `site shift ${r.shiftsiteId} was not carried over`); continue; }
    if (before && !new Prisma.Decimal(r.start_index).equals(before.end_index)) {
      report.skips.push({ table, oldId: String(r.pumpIndex), reason: `NOTE kept as read: opens at ${r.start_index}, the reading before (${before.pumpIndex}, ${dayOf(before)}) closed at ${before.end_index}` });
    }
    const id = randomUUID();
    const typed = utc(r.date_created);
    data.push({
      id, pumpId: nozzle.pumpId, nozzleId: nozzle.id, itemId: nozzle.cuve.itemId, sellingPrice: new Prisma.Decimal(r.selling_price ?? 0),
      shiftSiteId, siteId, dateOn: new Date(`${dayOf(r)}T00:00:00Z`), attendantId: attendantId ?? actor.id,
      startIndex: new Prisma.Decimal(r.start_index), endIndex: new Prisma.Decimal(r.end_index),
      createdBy: attendantId ?? actor.id, confirmedBy: actor.id, confirmedAt: typed, createdAt: typed,
    });
    mapRows.push([r.pumpIndex, id]);
    report.created();
  }

  for (let i = 0; i < data.length; i += 1000) {
    await tx.pumpIndex.createMany({ data: data.slice(i, i + 1000) });
    const part = mapRows.slice(i, i + 1000);
    await tx.$executeRawUnsafe(
      `INSERT INTO \`${LEGACY_DB}\`.legacy_id_map (old_table, old_id, new_table, new_id, action) VALUES ${part.map(() => "(?, ?, 'PumpIndex', ?, 'created')").join(",")}`,
      ...part.flatMap(([oldId, newId]) => [table, String(oldId), newId]));
  }
}
