/**
 * Shifts, before any sale: every old sale names its site shift
 * (tbl_transaction.shift_id → tbl_shift_site), and so do index readings.
 *
 *   shifts  first, the new database's own shifts are cleared (TblShift, TblShiftSite, their
 *           pump plans), so the old ones come in whole and every run gives the same result.
 *           Only while nothing uses them: a rota row, a sale or an index reading on one
 *           stops the step, naming what holds it. Not again once the old shifts are in.
 *           tbl_shift (3)        → TblShift: created with the hours most old sites used
 *                                  for it (old hours are per site)
 *           tbl_shift_site (33)  → TblShiftSite, one per site and shift; the pair the
 *                                  new database already has is matched, the rest created
 *                                  switched ON (status 1), as the app needs to roster and sell
 *   rota    tbl_time_table       → TblTimeTable, from HISTORY_FROM, the days already
 *                                  planned ahead included
 *           tbl_pump_attender    → TblPumpAttendant + PumpAttendantNozzle, on the rota row
 *                                  of the same person, shift and day
 *
 * Old → new, column by column:
 *   tbl_shift_site: shift_id, site_id → shiftId, siteId (id map); turnon_at → turnonAt.
 *     start_at/end_at are per site in the old system but per shift in the new one
 *     (TblShift.startAt/endAt): the new hours stay, the old ones are listed where they differ.
 *     sts (1 = the shift open right now, 2 = closed) is not the new status (1 = offered at
 *     the site): every old site shift was in use, so it comes in as 1.
 *   tbl_time_table: days (1 = Monday, as in the new one), date_on → dateOn, siteshiftId →
 *     siteShiftId, users → userId, site → siteId, extra_shift → extraShift,
 *     chief = the row's own user → isChief (otherwise it names somebody else's row),
 *     status 1 → 0 planned (the old system kept no attendance), 2 → 2 absent,
 *     0 → skipped (withdrawn); date_created → createdAt. isSuport has no old column: false.
 *     The same person twice on one shift and day is one row (extra shift / chief kept if either says so).
 *   tbl_pump_attender: pumpId, nozzleId (a JSON list) → pumpId, nozzles (id map),
 *     date_created + sitshiftId + user → the rota row; day is the weekday, read from the date.
 *     A nozzle that is not on that pump is left out and listed; so is an assignment with
 *     no rota row (the new app always hangs a pump on a rostered day).
 *
 * The rota is written in bulk and marked done once (`legacy_rota/done`): the sales
 * need the site shift (mapped), not the rota rows.
 */
import { randomUUID } from "node:crypto";
import { HISTORY_FROM, lastOldId, readOld, setWatermark, watermark, type IdMap, type Report, type Tx } from "../context.js";

type OldShift = { id: number; name: string };
type OldSiteShift = { id: number; shift: number; site: number; start_at: string | null; end_at: string | null; turnon_at: Date | null };
type OldRota = { id: number; days: number; date_on: Date; ss: number; users: number; chief: number; site: number; status: number; extra: number; created: Date | null };
type OldPumpAtt = { id: number; pump: number; nozzles: string | null; ss: number; user: number; site: number; day: Date };

const ABSENT = 2;
const day = (d: Date) => d.toISOString().slice(0, 10);
const hhmm = (t: Date | string | null) => (t === null ? "" : typeof t === "string" ? t.slice(0, 5) : t.toISOString().slice(11, 16));

export async function migrateShifts(tx: Tx, ids: IdMap, report: Report) {
  if (!(await ids.all("tbl_shift")).size) await clearNewShifts(tx, report);
  const newShifts = await tx.tblShift.findMany({ select: { id: true, name: true, startAt: true, endAt: true } });
  const key = (s: string) => s.toUpperCase().replace(/\s+/g, "");
  // The hours most sites used for each old shift: the new system keeps one set per shift.
  const usual = new Map<number, { start: string; end: string }>();
  for (const h of await readOld<{ shift: number; start: string; end: string; n: bigint }>(tx, `
    SELECT shift_id shift, TIME_FORMAT(start_at, '%H:%i') start, TIME_FORMAT(end_at, '%H:%i') end, COUNT(*) n
    FROM {old}.tbl_shift_site GROUP BY shift_id, start, end ORDER BY n DESC`)) {
    if (!usual.has(Number(h.shift))) usual.set(Number(h.shift), { start: h.start, end: h.end });
  }

  for (const s of await readOld<OldShift>(tx, "SELECT shittId id, shift_name name FROM {old}.tbl_shift")) {
    if (await ids.has("tbl_shift", s.id)) { report.existing(); continue; }
    const match = newShifts.find((n) => key(n.name) === key(s.name));
    if (match) { await ids.set("tbl_shift", s.id, "TblShift", match.id, "matched"); report.matched(); continue; }
    const hours = usual.get(Number(s.id));
    if (!hours) { report.reject("tbl_shift", s.id, `"${s.name}" has no site in the old system, so its hours are unknown`); continue; }
    const made = await tx.tblShift.create({
      data: { name: s.name.trim(), startAt: new Date(`1970-01-01T${hours.start}:00Z`), endAt: new Date(`1970-01-01T${hours.end}:00Z`), status: true },
      select: { id: true, name: true, startAt: true, endAt: true },
    });
    newShifts.push(made);
    await ids.set("tbl_shift", s.id, "TblShift", made.id, "created");
    report.created();
  }

  const existing = await tx.tblShiftSite.findMany({ select: { id: true, siteId: true, shiftId: true } });
  const rows = await readOld<OldSiteShift>(tx, `
    SELECT ssiteId id, shift_id shift, site_id site, TIME_FORMAT(start_at, '%H:%i') start_at, TIME_FORMAT(end_at, '%H:%i') end_at, turnon_at
    FROM {old}.tbl_shift_site ORDER BY site_id, shift_id`);
  for (const r of rows) {
    if (await ids.has("tbl_shift_site", r.id)) { report.existing(); continue; }
    const shiftId = await ids.get("tbl_shift", r.shift);
    const siteId = await ids.get("tbl_sites", r.site);
    if (!shiftId) { report.reject("tbl_shift_site", r.id, `old shift ${r.shift} is not mapped`); continue; }
    if (!siteId || siteId === "central") { report.skip("tbl_shift_site", r.id, `site ${r.site} was not carried over`); continue; }
    const shift = newShifts.find((n) => n.id === shiftId)!;
    if (r.start_at !== hhmm(shift.startAt) || r.end_at !== hhmm(shift.endAt)) {
      report.skips.push({ table: "tbl_shift_site", oldId: String(r.id),
        reason: `HOURS: old ${r.start_at}–${r.end_at} at site ${r.site}; the new ${shift.name} runs ${hhmm(shift.startAt)}–${hhmm(shift.endAt)} everywhere` });
    }
    const same = existing.find((e) => e.siteId === siteId && e.shiftId === shiftId);
    if (same) { await ids.set("tbl_shift_site", r.id, "TblShiftSite", same.id, "matched"); report.matched(); continue; }
    const made = await tx.tblShiftSite.create({
      data: { siteId, shiftId, status: 1, ...(r.turnon_at ? { turnonAt: r.turnon_at } : {}) },
      select: { id: true },
    });
    await ids.set("tbl_shift_site", r.id, "TblShiftSite", made.id, "created");
    report.created();
  }
}

export async function migrateRota(tx: Tx, ids: IdMap, report: Report) {
  if (await ids.has("legacy_rota", "done")) { report.existing(); return; }
  await buildRota(tx, ids, report, null);
  await ids.set("legacy_rota", "done", "TblTimeTable", "*", "created");
  // A later top-up starts after what is here now.
  await setWatermark(ids, "rota", "tbl_time_table", await lastOldId(tx, "tbl_time_table", "timeId"));
  await setWatermark(ids, "rota", "tbl_pump_attender", await lastOldId(tx, "tbl_pump_attender", "pumpattId"));
}

/**
 * Top-up: the old time table rows and pump assignments written since the
 * last run (ids past the watermark). A person already on that site shift and
 * day — rostered in the new system, or carried over before — is left as they
 * are, pumps included: the new system's roster wins.
 */
export async function migrateRotaTopup(tx: Tx, ids: IdMap, report: Report) {
  if (!(await ids.has("legacy_rota", "done"))) throw new Error("run rota first");
  const after = { rota: await watermark(ids, "rota", "tbl_time_table"), pumps: await watermark(ids, "rota", "tbl_pump_attender") };
  await buildRota(tx, ids, report, after);
  await setWatermark(ids, "rota", "tbl_time_table", Math.max(after.rota, await lastOldId(tx, "tbl_time_table", "timeId")));
  await setWatermark(ids, "rota", "tbl_pump_attender", Math.max(after.pumps, await lastOldId(tx, "tbl_pump_attender", "pumpattId")));
}

async function buildRota(tx: Tx, ids: IdMap, report: Report, after: { rota: number; pumps: number } | null) {
  const [shiftSites, users, sites, pumps, nozzles] = await Promise.all([
    ids.all("tbl_shift_site"), ids.all("tbl_users"), ids.all("tbl_sites"), ids.all("tbl_pomp"), ids.all("tbl_nozzle"),
  ]);
  const nozzlePump = new Map((await tx.tblNozzle.findMany({ select: { id: true, pumpId: true } })).map((n) => [n.id, n.pumpId]));

  // ── The rota: one row per person, site shift and day ──
  const old = await readOld<OldRota>(tx, `
    SELECT timeId id, days, date_on, siteshiftId ss, users, chief, site, status, extra_shift extra, date_created created
    FROM {old}.tbl_time_table WHERE date_on >= '${HISTORY_FROM}' ${after ? `AND timeId > ${after.rota}` : ""} ORDER BY date_on, timeId`);
  type Row = { id: string; days: number; dateOn: Date; siteShiftId: string; userId: string; siteId: string; status: number; extraShift: number; isChief: boolean; createdAt: Date };
  const rota = new Map<string, Row>(); // user|siteShift|day
  let merged = 0;
  for (const r of old) {
    const status = Number(r.status);
    if (status === 0) { report.skip("tbl_time_table", r.id, "withdrawn in the old system (status 0)"); continue; }
    const siteShiftId = shiftSites.get(String(r.ss))?.newId;
    const userId = users.get(String(r.users))?.newId;
    const siteId = sites.get(String(r.site))?.newId;
    if (!siteShiftId) { report.skip("tbl_time_table", r.id, `site shift ${r.ss} was not carried over`); continue; }
    if (!userId) { report.skip("tbl_time_table", r.id, `user ${r.users} was not carried over`); continue; }
    if (!siteId || siteId === "central") { report.skip("tbl_time_table", r.id, `site ${r.site} was not carried over`); continue; }
    const k = `${userId}|${siteShiftId}|${day(r.date_on)}`;
    const isChief = Number(r.chief) > 0 && Number(r.chief) === Number(r.users);
    const have = rota.get(k);
    if (have) {
      // The same person twice on one shift and day: one row, keeping what either said.
      have.extraShift = Math.max(have.extraShift, Number(r.extra) ? 1 : 0);
      have.isChief ||= isChief;
      if (status !== ABSENT) have.status = 0;
      merged++;
      continue;
    }
    rota.set(k, {
      id: randomUUID(), days: Number(r.days), dateOn: new Date(`${day(r.date_on)}T00:00:00Z`), siteShiftId, userId, siteId,
      status: status === ABSENT ? ABSENT : 0, extraShift: Number(r.extra) ? 1 : 0, isChief,
      createdAt: r.created ? new Date(`${day(r.created)}T00:00:00Z`) : new Date(`${day(r.date_on)}T00:00:00Z`),
    });
  }

  // A top-up: who the new database already has on those days stays as it is.
  const existing = new Set<string>();
  if (after) {
    const days = [...new Set(old.map((r) => day(r.date_on)))];
    const att0 = await readOld<{ day: Date }>(tx, `SELECT DISTINCT DATE(date_created) day FROM {old}.tbl_pump_attender WHERE pumpattId > ${after.pumps}`);
    for (const a of att0) days.push(day(a.day));
    if (days.length) {
      const rows = await tx.tblTimeTable.findMany({
        where: { dateOn: { in: [...new Set(days)].map((d) => new Date(`${d}T00:00:00Z`)) } },
        select: { userId: true, siteShiftId: true, dateOn: true },
      });
      for (const r of rows) existing.add(`${r.userId}|${r.siteShiftId}|${day(r.dateOn)}`);
    }
    let kept = 0;
    for (const [k] of rota) if (existing.has(k)) { rota.delete(k); kept++; }
    if (kept) report.skips.push({ table: "tbl_time_table", oldId: "kept", reason: `${kept} people already on that site shift and day in the new system: left as they are` });
  }

  // ── Pumps on each rostered day ──
  const att = await readOld<OldPumpAtt>(tx, `
    SELECT pumpattId id, pumpId pump, nozzleId nozzles, sitshiftId ss, user, site_id site, date_created day
    FROM {old}.tbl_pump_attender WHERE date_created >= '${HISTORY_FROM}' ${after ? `AND pumpattId > ${after.pumps}` : ""} ORDER BY date_created, pumpattId`);
  const onPump = new Map<string, { id: string; pumpId: string; timeTableId: string; nozzles: Set<string> }>(); // rota row|pump
  let noRota = 0, wrongNozzle = 0;
  for (const a of att) {
    const userId = users.get(String(a.user))?.newId;
    const siteShiftId = shiftSites.get(String(a.ss))?.newId;
    const pumpId = pumps.get(String(a.pump))?.newId;
    if (!pumpId) { report.skip("tbl_pump_attender", a.id, `pump ${a.pump} was not carried over`); continue; }
    const k0 = userId && siteShiftId ? `${userId}|${siteShiftId}|${day(a.day)}` : "";
    if (existing.has(k0)) continue;
    const row = rota.get(k0);
    if (!row) { noRota++; report.skip("tbl_pump_attender", a.id, `no rota row for user ${a.user} on site shift ${a.ss}, ${day(a.day)}`); continue; }
    const k = `${row.id}|${pumpId}`;
    const entry = onPump.get(k) ?? { id: randomUUID(), pumpId, timeTableId: row.id, nozzles: new Set<string>() };
    onPump.set(k, entry);
    let list: unknown = [];
    try { list = JSON.parse(a.nozzles ?? "[]"); } catch { list = String(a.nozzles ?? "").split(","); }
    for (const n of Array.isArray(list) ? list : [list]) {
      const nozzleId = nozzles.get(String(n).trim())?.newId;
      if (!nozzleId) continue;
      if (nozzlePump.get(nozzleId) !== pumpId) { wrongNozzle++; continue; }
      entry.nozzles.add(nozzleId);
    }
  }

  // ── Write ──
  const rows = [...rota.values()];
  for (let i = 0; i < rows.length; i += 2000) await tx.tblTimeTable.createMany({ data: rows.slice(i, i + 2000).map((r) => ({ ...r, isSuport: false })) });
  const pa = [...onPump.values()];
  for (let i = 0; i < pa.length; i += 2000) {
    await tx.tblPumpAttendant.createMany({ data: pa.slice(i, i + 2000).map((p) => ({ id: p.id, pumpId: p.pumpId, timeTableId: p.timeTableId })) });
  }
  const pn = pa.flatMap((p) => [...p.nozzles].map((nozzleId) => ({ id: randomUUID(), pumpAttendantId: p.id, nozzleId })));
  for (let i = 0; i < pn.length; i += 2000) await tx.pumpAttendantNozzle.createMany({ data: pn.slice(i, i + 2000) });

  report.counts.created += rows.length;
  const days = rows.map((r) => day(r.dateOn)).sort();
  report.skips.push({ table: "legacy_rota", oldId: "summary", reason:
    `${after ? `top-up after time table ${after.rota} / pump assignment ${after.pumps}` : `from ${HISTORY_FROM}`}: ${old.length} old rota rows → ${rows.length} (${merged} duplicates merged), ${days[0] ?? "-"} to ${days.at(-1) ?? "-"}; `
    + `${rows.filter((r) => r.status === ABSENT).length} absent, ${rows.filter((r) => r.isChief).length} chiefs, ${rows.filter((r) => r.extraShift).length} extra shifts; `
    + `${att.length} pump assignments → ${pa.length} pumps on rostered days with ${pn.length} nozzles; ${noRota} without a rota row, ${wrongNozzle} nozzles not on their pump` });
}

/** Empties the new database's own shifts before the old ones come in — refusing while anything uses them. */
async function clearNewShifts(tx: Tx, report: Report) {
  const [rota, sales, fuelSales, readings, shifts, siteShifts, plans] = await Promise.all([
    tx.tblTimeTable.count(), tx.generalTransaction.count({ where: { shiftId: { not: null } } }),
    tx.fuelSale.count({ where: { shiftId: { not: null } } }), tx.pumpIndex.count(),
    tx.tblShift.count(), tx.tblShiftSite.count(), tx.pumpAttendantPlan.count(),
  ]);
  const used = [[rota, "rota rows"], [sales, "POS sales"], [fuelSales, "fuel sales"], [readings, "pump index readings"]]
    .filter(([n]) => Number(n) > 0).map(([n, what]) => `${n} ${what}`);
  if (used.length) {
    throw new Error(`the new database's shifts are in use (${used.join(", ")}): they cannot be cleared for the old ones. `
      + "Start from a database with no rota, sales or index readings on its shifts.");
  }
  if (!shifts && !siteShifts) return;
  await tx.tblPumpAttendant.deleteMany({ where: { fromPlanId: { not: null } } });
  await tx.pumpAttendantPlanNozzle.deleteMany({});
  await tx.pumpAttendantPlan.deleteMany({});
  await tx.tblShiftSite.deleteMany({});
  await tx.tblShift.deleteMany({});
  report.skips.unshift({ table: "TblShift", oldId: "cleared",
    reason: `the new database's own ${shifts} shifts, ${siteShifts} site shifts and ${plans} pump plans were cleared, so the old shifts come in whole` });
}
