/**
 * After a migration: does the new database match the old system? Read-only.
 *
 *   pnpm legacy:check
 *
 * 1. LubBay stock, every product at every place: the old balance
 *    (tbl_item_stock, summed per pack and site) against what the new system
 *    holds, central batches and site stock, converted exactly as the
 *    migration converts (old quantity × the unit's factor ÷ old units per pack).
 * 1b. No conversion: every old pack's new unit holds the old litres (pieces) per pack, so
 *    old quantities come over as they are — a pack in millilitres or a rounded size is listed.
 * 1c. Site prices: each site's price in force in the old system (tbl_iSte_price, per litre or
 *    piece) × the pack, against what the new system sells at there. A price staff set in the
 *    new system after the migration is listed, not a failure. Fuel is left out: it sells at the company price.
 * 2. Card balances, card by card: tbl_cards.balance against Card.balance.
 * 3. What was not carried: every step report's rejected rows, by reason.
 *
 * Prints a summary and writes scripts/legacy/reports/check.json with every
 * difference. Exits 1 when stock or a card balance does not match.
 */
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "../../prisma/generated/prisma/client.js";
import { LEGACY_DB, oldPerPack } from "./context.js";
import { CENTRAL } from "./steps/sites.js";

const db = new PrismaClient();
const old = <T>(sql: string) => db.$queryRawUnsafe<T[]>(sql.replaceAll("{old}", `\`${LEGACY_DB}\``));
const map = async (table: string) => new Map((await db.$queryRawUnsafe<{ old_id: string; new_id: string; factor: unknown }[]>(
  `SELECT old_id, new_id, factor FROM \`${LEGACY_DB}\`.legacy_id_map WHERE old_table = ?`, table))
  .map((r) => [r.old_id, { newId: r.new_id, factor: r.factor === null ? 1 : Number(r.factor) }]));
/** Hundredths, as the migration counts: no float drift. */
const c = (n: number) => Math.round(n * 100);
const perPack = oldPerPack;

const report: Record<string, unknown> = {};
let failed = false;

// ── 1. LubBay stock ──
{
  const packs = await map("tbl_item_assign");
  const sites = await map("tbl_sites");
  const units = new Map((await db.itemUnit.findMany({ select: { id: true, factorialValue: true, item: { select: { name: true, isService: true } }, unit: { select: { code: true } } } }))
    .map((u) => [u.id, { fac: Number(u.factorialValue), label: `${u.item.name} (${u.unit.code})`, service: u.item.isService }]));
  // Shop products only: fuel (class 1) lives in tanks.
  const shop = new Set((await old<{ a: number }>(`
    SELECT a.assign_id a FROM {old}.tbl_item_assign a JOIN {old}.tbl_ucateg u ON u.ucateg_id = a.catg_id
    JOIN {old}.tbl_categories c ON c.catg_id = u.categ_id JOIN {old}.tbl_items i ON i.item_id = c.itm_id WHERE i.class_item <> 1`)).map((r) => Number(r.a)));
  const want = new Map<string, number>();
  let unmappedOld = 0;
  for (const b of await old<{ a: number; s: number; q: number }>("SELECT iassign_id a, isite_id s, SUM(iquantity) q FROM {old}.tbl_item_stock GROUP BY iassign_id, isite_id")) {
    if (!shop.has(Number(b.a))) continue;
    const pack = packs.get(String(b.a));
    const place = sites.get(String(b.s))?.newId;
    const unit = pack && units.get(pack.newId);
    if (!pack || !place || !unit) { if (Math.abs(Number(b.q)) > 0.004) unmappedOld++; continue; }
    if (unit.service) continue;
    const k = `${pack.newId}|${place}`;
    want.set(k, (want.get(k) ?? 0) + c(Number(b.q) * unit.fac / perPack(pack.factor)));
  }
  const have = new Map<string, number>();
  for (const b of await db.lubBayBatch.groupBy({ by: ["itemUnitId"], _sum: { onHand: true } })) {
    have.set(`${b.itemUnitId}|${CENTRAL}`, c(Number(b._sum.onHand ?? 0)));
  }
  for (const s of await db.$queryRawUnsafe<{ u: string; site: string; q: unknown }[]>(
    "SELECT b.itemUnitId u, s.siteId site, SUM(s.quantity) q FROM LubBaySiteStock s JOIN LubBayBatch b ON b.id = s.batchId GROUP BY b.itemUnitId, s.siteId")) {
    have.set(`${s.u}|${s.site}`, c(Number(s.q)));
  }
  const siteName = new Map((await db.tblSite.findMany({ select: { id: true, name: true } })).map((s) => [s.id, s.name]));
  const diffs: Array<{ product: string; place: string; old: number; now: number }> = [];
  for (const k of new Set([...want.keys(), ...have.keys()])) {
    const w = want.get(k) ?? 0, h = have.get(k) ?? 0;
    if (w === h) continue;
    const [unitId, place] = k.split("|");
    diffs.push({ product: units.get(unitId)?.label ?? unitId, place: place === CENTRAL ? "Central stock" : (siteName.get(place) ?? place), old: w / 100, now: h / 100 });
  }
  const checked = new Set([...want.keys(), ...have.keys()]).size;
  console.log(`LubBay stock: ${checked} product/places checked, ${diffs.length} differ${unmappedOld ? `; ${unmappedOld} old balances on packs or sites not carried (see items/sites reports)` : ""}`);
  for (const d of diffs.slice(0, 15)) console.log(`   ${d.product} @ ${d.place}: old ${d.old}, new ${d.now}`);
  report.stock = { checked, differ: diffs.length, unmappedOld, diffs };
  if (diffs.length) failed = true;
}

// ── 1b. No conversion: a pack holds the old litres per pack, so an old quantity is the new one as it is ──
{
  const packs = await map("tbl_item_assign");
  const units = new Map((await db.itemUnit.findMany({ select: { id: true, factorialValue: true, item: { select: { name: true } }, unit: { select: { code: true } } } }))
    .map((u) => [u.id, { fac: u.factorialValue, label: `${u.item.name} (${u.unit.code})` }]));
  const converted: Array<{ pack: string; newSize: number; oldPerPack: number }> = [];
  for (const [oldId, p] of packs) {
    const u = units.get(p.newId);
    if (u && u.fac !== oldPerPack(p.factor)) converted.push({ pack: `${u.label} ← old ${oldId}`, newSize: u.fac, oldPerPack: oldPerPack(p.factor) });
  }
  console.log(`No conversion: ${packs.size} old packs, ${converted.length} counted in another measure than the old litres/pieces`);
  for (const x of converted.slice(0, 15)) console.log(`   ${x.pack}: new pack holds ${x.newSize}, old ${x.oldPerPack}`);
  report.conversion = converted;
  if (converted.length) failed = true;
}

// ── 1c. Site prices ──
{
  const packs = await map("tbl_item_assign"), sites = await map("tbl_sites"), prices = await map("tbl_iSte_price");
  const carried = new Set([...prices.values()].map((p) => p.newId));
  const rows = await db.siteItemPrice.findMany({ select: { id: true, siteId: true, itemUnitId: true, price: true, status: true } });
  const own = new Map(rows.filter((r) => r.status === "active").map((r) => [`${r.siteId}|${r.itemUnitId}`, r]));
  const carriedAt = new Set(rows.filter((r) => carried.has(r.id)).map((r) => `${r.siteId}|${r.itemUnitId}`));
  const shared = new Map((await db.lubBayOrderPrice.findMany({ where: { status: "active", sellingPrice: { not: null } }, orderBy: { createdAt: "asc" }, select: { itemUnitId: true, sellingPrice: true } }))
    .map((r) => [r.itemUnitId, Number(r.sellingPrice)]));
  const units = new Map((await db.itemUnit.findMany({ select: { id: true, item: { select: { name: true } }, unit: { select: { code: true } } } })).map((u) => [u.id, `${u.item.name} (${u.unit.code})`]));
  const siteNames = new Map((await db.tblSite.findMany({ select: { id: true, name: true } })).map((s) => [s.id, s.name]));
  const fuel = new Set((await db.itemUnit.findMany({ where: { item: { cuves: { some: {} } } }, select: { id: true } })).map((u) => u.id));
  const seen = new Set<string>();
  const diffs: Array<{ product?: string; site?: string; old: number; now: number | null }> = [], changedSince: typeof diffs = [];
  for (const r of await old<{ a: number; s: number; p: number }>(
    "SELECT asgn_id a, iSite_id s, s_price p FROM {old}.tbl_iSte_price WHERE p_sts = 1 AND type_id = 2 AND s_price > 0 ORDER BY recorded_date DESC, sprice_id DESC")) {
    const pack = packs.get(String(r.a)), site = sites.get(String(r.s))?.newId;
    if (!pack || !site || site === CENTRAL || fuel.has(pack.newId)) continue;
    const k = `${site}|${pack.newId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const want = c(Number(r.p) * perPack(pack.factor)), mine = own.get(k);
    const now = mine ? Number(mine.price) : (shared.get(pack.newId) ?? null);
    if (now !== null && Math.abs(c(now) - want) <= 1) continue;
    const row = { product: units.get(pack.newId), site: siteNames.get(site), old: want / 100, now };
    (carriedAt.has(k) && (!mine || !carried.has(mine.id)) ? changedSince : diffs).push(row);
  }
  console.log(`Site prices: ${seen.size} checked, ${diffs.length} differ; ${changedSince.length} changed here since the migration`);
  for (const d of diffs.slice(0, 15)) console.log(`   ${d.product} @ ${d.site}: old ${d.old}, new ${d.now}`);
  report.sitePrices = { checked: seen.size, differ: diffs.length, diffs, changedSince };
  if (diffs.length) failed = true;
}

// ── 2. Card balances ──
{
  const cards = await map("tbl_cards");
  const now = new Map((await db.card.findMany({ select: { id: true, serialNumber: true, balance: true } })).map((k) => [String(k.id), k]));
  const diffs: Array<{ oldCard: number; serial: string | null; old: number; now: number }> = [];
  let checked = 0, notCarried = 0, oldTotal = 0, newTotal = 0;
  for (const k of await old<{ card_id: number; balance: number }>("SELECT card_id, balance FROM {old}.tbl_cards")) {
    const m = cards.get(String(k.card_id));
    const card = m && now.get(m.newId);
    if (!card) { if (Math.abs(Number(k.balance)) > 0.004) notCarried++; continue; }
    checked++;
    oldTotal += c(Number(k.balance));
    newTotal += c(Number(card.balance));
    if (c(Number(k.balance)) !== c(Number(card.balance))) diffs.push({ oldCard: Number(k.card_id), serial: card.serialNumber, old: Number(k.balance), now: Number(card.balance) });
  }
  console.log(`Card balances: ${checked} cards checked, ${diffs.length} differ; totals old ${(oldTotal / 100).toFixed(2)} / new ${(newTotal / 100).toFixed(2)}${notCarried ? `; ${notCarried} old cards with money not carried (see clients report)` : ""}`);
  for (const d of diffs.slice(0, 15)) console.log(`   old card ${d.oldCard} (${d.serial}): old ${d.old}, new ${d.now}`);
  report.cards = { checked, differ: diffs.length, notCarried, oldTotal: oldTotal / 100, newTotal: newTotal / 100, diffs };
  if (diffs.length) failed = true;
}

// ── 3. What every step did not carry ──
{
  const dir = path.join(import.meta.dirname, "reports");
  const steps: Record<string, { rejected: number; reasons: Record<string, number> }> = {};
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "check.json")) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as { rejected?: Array<{ reason: string }> };
    const rejects = Array.isArray(data.rejected) ? data.rejected : [];
    if (!rejects.length) continue;
    const reasons: Record<string, number> = {};
    // The reason's first words, without the numbers that make every one unique.
    for (const r of rejects) { const key = r.reason.replace(/[\d.,]+/g, "#").slice(0, 90); reasons[key] = (reasons[key] ?? 0) + 1; }
    steps[file.replace(/\.json$/, "")] = { rejected: rejects.length, reasons };
  }
  const total = Object.values(steps).reduce((s, x) => s + x.rejected, 0);
  console.log(`Not carried (rejected, with a reason): ${total} old rows${total ? "" : " — none"}`);
  for (const [step, x] of Object.entries(steps)) {
    console.log(`   ${step}: ${x.rejected}`);
    for (const [reason, n] of Object.entries(x.reasons).sort((a, b) => b[1] - a[1]).slice(0, 3)) console.log(`      ${n} × ${reason}`);
  }
  report.rejected = steps;
}

fs.writeFileSync(path.join(import.meta.dirname, "reports", "check.json"), JSON.stringify(report, null, 1));
console.log(failed ? "\nDOES NOT MATCH — details in scripts/legacy/reports/check.json" : "\nMATCHES the old system — details in scripts/legacy/reports/check.json");
await db.$disconnect();
process.exit(failed ? 1 : 0);
