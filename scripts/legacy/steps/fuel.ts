/**
 * Fuel stations: tanks, pumps, displays and nozzles (`fuel`), then what is in
 * each tank on the day of the switch (`tank-levels`).
 *
 *   tbl_cuve    → TblCuve      product: the old category's new item (AGO, PMS)
 *   tbl_pomp    → TblPump      matched to a pump the site already has by name ("PUMP 1" = "PUMP1")
 *   tbl_display → TblDisplay
 *   tbl_nozzle  → TblNozzle    the code must be unique: a missing or repeated
 *                              one becomes OLD-N<id>, listed in the report
 * Equipment at a site that was not carried over is skipped with it.
 *
 * Tank levels: the last dip (tbl_tank_gauge) of each tank becomes its balance,
 * with a CuveTransaction (received, IN) saying where it came from. Once only.
 *
 * Pump indexes are not copied: in the new app a nozzle's first reading types
 * its own opening figure and every later one carries it. The last old index of
 * each nozzle is written to reports/nozzle-opening-index.csv for the sites.
 */
import fs from "node:fs";
import path from "node:path";
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { clean, migrationActor, normalizeName, quote, readOld, type IdMap, type Report, type Tx } from "../context.js";
import { CENTRAL } from "./sites.js";

const status = (on: unknown) => (Number(on) === 1 ? ("active" as const) : ("inactive" as const));
const D = (n: number | string | null | undefined) => new Prisma.Decimal(n === null || n === undefined || n === "" ? 0 : n);

async function siteOf(ids: IdMap, oldSite: number | null) {
  const id = await ids.get("tbl_sites", oldSite);
  return id && id !== CENTRAL ? id : undefined;
}

export async function migrateFuel(tx: Tx, ids: IdMap, report: Report) {
  // ── Tanks ──
  const productItem = new Map<number, string>();
  for (const row of await readOld<{ categ_id: number; assign_id: number }>(tx, `
      SELECT uc.categ_id, a.assign_id FROM {old}.tbl_item_assign a JOIN {old}.tbl_ucateg uc ON uc.ucateg_id = a.catg_id
      WHERE uc.categ_id IN (SELECT DISTINCT productId FROM {old}.tbl_cuve)`)) {
    const unitId = await ids.get("tbl_item_assign", row.assign_id);
    if (!unitId || productItem.has(row.categ_id)) continue;
    const unit = await tx.itemUnit.findUnique({ where: { id: unitId }, select: { itemId: true } });
    if (unit) productItem.set(row.categ_id, unit.itemId);
  }
  const tanks = await readOld<{ cuve_id: number; cuve_name: string; size: string | null; productId: number; site_id: number; cuve_min: number | null; cuve_max: number | null; deadstock: number | null }>(tx,
    "SELECT cuve_id, cuve_name, size, productId, site_id, cuve_min, cuve_max, deadstock FROM {old}.tbl_cuve ORDER BY cuve_id");
  for (const t of tanks) {
    if (await ids.has("tbl_cuve", t.cuve_id)) { report.existing(); continue; }
    const siteId = await siteOf(ids, t.site_id);
    if (!siteId) { report.skip("tbl_cuve", t.cuve_id, `old site ${t.site_id} was not carried over`); continue; }
    const itemId = productItem.get(t.productId);
    if (!itemId) { report.reject("tbl_cuve", t.cuve_id, `its product (old ${t.productId}) has no new item — check AGO/PMS in items.csv`); continue; }
    const maximum = t.cuve_max ?? (Number(t.size) || 0);
    const made = await tx.tblCuve.create({
      data: { name: t.cuve_name.trim(), siteId, itemId, minimum: D(t.cuve_min), maximum: D(maximum), deadStock: D(t.deadstock) },
      select: { id: true },
    });
    await ids.set("tbl_cuve", t.cuve_id, "TblCuve", made.id, "created");
    report.created();
  }

  // ── Pumps ──
  const pumps = await readOld<{ pomp_id: number; pomp_name: string; p_status: number; site_id: number }>(tx,
    "SELECT pomp_id, pomp_name, p_status, site_id FROM {old}.tbl_pomp ORDER BY pomp_id");
  const compact = (name: string) => normalizeName(name).replace(/ /g, "");
  for (const p of pumps) {
    if (await ids.has("tbl_pomp", p.pomp_id)) { report.existing(); continue; }
    const siteId = await siteOf(ids, p.site_id);
    if (!siteId) { report.skip("tbl_pomp", p.pomp_id, `old site ${p.site_id} was not carried over`); continue; }
    const there = (await tx.tblPump.findMany({ where: { siteId }, select: { id: true, name: true } })).find((x) => compact(x.name) === compact(p.pomp_name));
    if (there) { await ids.set("tbl_pomp", p.pomp_id, "TblPump", there.id, "matched"); report.matched(); continue; }
    const site = await tx.tblSite.findUniqueOrThrow({ where: { id: siteId }, select: { status: true } });
    const made = await tx.tblPump.create({
      data: { name: p.pomp_name.trim(), siteId, status: site.status === "active" ? status(p.p_status) : "inactive" }, select: { id: true },
    });
    await ids.set("tbl_pomp", p.pomp_id, "TblPump", made.id, "created");
    report.created();
  }

  // ── Displays ──
  // Many old displays have no pump; their nozzles say which pump they are on (when they all agree).
  const displays = await readOld<{ disp_id: number; disp_name: string | null; disp_code: string | null; pomp_id: number | null; status: number; nozzle_pumps: string | null }>(tx, `
    SELECT d.disp_id, d.disp_name, d.disp_code, d.pomp_id, d.status,
      (SELECT GROUP_CONCAT(DISTINCT n.pomp_id) FROM {old}.tbl_nozzle n WHERE n.disp_id = d.disp_id) nozzle_pumps
    FROM {old}.tbl_display d ORDER BY d.disp_id`);
  // A display with no pump of its own whose nozzles are on several pumps becomes one display per pump
  // (same name), keyed "<display>@<pump>": in the new system a display sits on exactly one pump.
  for (const d of displays) {
    const fromNozzles = (d.nozzle_pumps ?? "").split(",").filter(Boolean).map(Number);
    const onPumps = d.pomp_id !== null ? [{ key: String(d.disp_id), pump: d.pomp_id }]
      : fromNozzles.length === 1 ? [{ key: String(d.disp_id), pump: fromNozzles[0] }]
      : fromNozzles.map((pump) => ({ key: `${d.disp_id}@${pump}`, pump }));
    if (!onPumps.length) { report.skip("tbl_display", d.disp_id, "no pump and no nozzle"); continue; }
    for (const { key, pump } of onPumps) {
      if (await ids.has("tbl_display", key)) { report.existing(); continue; }
      const pumpId = await ids.get("tbl_pomp", pump);
      if (!pumpId) { report.skip("tbl_display", key, `its pump (old ${pump}) was not carried over`); continue; }
      const name = clean(d.disp_name) ?? `Display ${d.disp_id}`;
      const made = await tx.tblDisplay.create({ data: { name, code: clean(d.disp_code) ?? name, pumpId, status: status(d.status) }, select: { id: true } });
      await ids.set("tbl_display", key, "TblDisplay", made.id, "created");
      report.created();
    }
  }

  // ── Nozzles ──
  const nozzles = await readOld<{ nozzle_id: number; nozzle_name: string; nozle_code: string | null; pomp_id: number; disp_id: number; tank_id: number; nzle_sts: number }>(tx,
    "SELECT nozzle_id, nozzle_name, nozle_code, pomp_id, disp_id, tank_id, nzle_sts FROM {old}.tbl_nozzle ORDER BY nozzle_id");
  const codeUses = new Map<string, number>();
  for (const n of nozzles) { const c = clean(n.nozle_code); if (c) codeUses.set(c, (codeUses.get(c) ?? 0) + 1); }
  for (const n of nozzles) {
    if (await ids.has("tbl_nozzle", n.nozzle_id)) { report.existing(); continue; }
    const [pumpId, displayId, cuveId] = await Promise.all([
      ids.get("tbl_pomp", n.pomp_id),
      ids.get("tbl_display", n.disp_id).then((id) => id ?? ids.get("tbl_display", `${n.disp_id}@${n.pomp_id}`)),
      ids.get("tbl_cuve", n.tank_id),
    ]);
    if (!pumpId) { report.skip("tbl_nozzle", n.nozzle_id, `its pump (old ${n.pomp_id}) was not carried over`); continue; }
    if (!displayId || !cuveId) { report.reject("tbl_nozzle", n.nozzle_id, `${!displayId ? `display ${n.disp_id}` : `tank ${n.tank_id}`} was not carried over`); continue; }
    let code = clean(n.nozle_code);
    const why = !code ? "had no code" : codeUses.get(code)! > 1 ? `shared code ${code} with ${codeUses.get(code)! - 1} other nozzle(s)` : "";
    if (why || (code && (await tx.tblNozzle.findUnique({ where: { nozzleCode: code }, select: { id: true } })))) code = `OLD-N${n.nozzle_id}`;
    const made = await tx.tblNozzle.create({
      data: { name: n.nozzle_name.trim(), nozzleCode: code!, pumpId, displayId, cuveId, status: status(n.nzle_sts) }, select: { id: true },
    });
    await ids.set("tbl_nozzle", n.nozzle_id, "TblNozzle", made.id, "created");
    report.created();
    if (why) report.skips.push({ table: "tbl_nozzle", oldId: String(n.nozzle_id), reason: `CREATED as ${code}: ${why} — put the real code in the app` });
  }

  await writeNozzleIndexes(tx, ids);
}

/** The last old reading of each nozzle: what its first reading in the new app opens at. */
async function writeNozzleIndexes(tx: Tx, ids: IdMap) {
  const rows = await readOld<{ nozzle_id: number; nozzle_name: string; site_name: string; pomp_name: string; end_index: number; updated_at: Date | null }>(tx, `
    SELECT n.nozzle_id, n.nozzle_name, s.site_name, p.pomp_name, pi.end_index, pi.updated_at
    FROM {old}.tbl_nozzle n
    JOIN {old}.tbl_sites s ON s.site_id = n.site_id
    JOIN {old}.tbl_pomp p ON p.pomp_id = n.pomp_id
    JOIN (SELECT nozzle_id, MAX(pumpIndex) last FROM {old}.tbl_pumpIndex GROUP BY nozzle_id) l ON l.nozzle_id = n.nozzle_id
    JOIN {old}.tbl_pumpIndex pi ON pi.pumpIndex = l.last
    ORDER BY s.site_name, p.pomp_name, n.nozzle_name`);
  const lines = [["site", "pump", "nozzle", "nozzle_code_new", "last_end_index", "read_at"].join(",")];
  for (const r of rows) {
    const id = await ids.get("tbl_nozzle", r.nozzle_id);
    if (!id) continue;
    const nozzle = await tx.tblNozzle.findUnique({ where: { id }, select: { nozzleCode: true } });
    lines.push([r.site_name, r.pomp_name, r.nozzle_name, nozzle?.nozzleCode ?? "", String(r.end_index), r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 16).replace("T", " ") : ""].map((v) => quote(String(v))).join(","));
  }
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "reports");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "nozzle-opening-index.csv"), lines.join("\n") + "\n");
}

// Tank levels moved to steps/tanks.ts (phase 5): they start from the last dip.
