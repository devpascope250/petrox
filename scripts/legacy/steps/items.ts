/**
 * Old products → new items and item units, reviewed through matches/items.csv.
 *
 * Old: class → group (tbl_items) → product (tbl_categories) → product in a
 * pack (tbl_ucateg: unit × pieces) → tbl_item_assign, which stock, sales and
 * prices point at. tbl_item_assign.catg_id is a tbl_ucateg id, not a
 * tbl_categories one: read directly it names the wrong product.
 * New: Item tree (class → group → product) and ItemUnit (a product in a pack,
 * `factorialValue` of the item's base unit).
 *
 * What an old quantity means: lubricants are counted in litres (or kg),
 * whatever the pack — 2080 of "RUBIA XT 15W40, 208L" is ten drums; fuel in
 * litres; gas per cylinder; spare parts per piece. In the new system a pack is
 * its own stock line, so an old pack goes to the new unit of the same size
 * (5L × 3 → 3X5L) and `factor` turns old quantities into new ones:
 * 1 ÷ litres per pack for lubricants, 1 for the rest. legacy_id_map keeps the
 * factor applied; stock and prices are converted with it.
 *
 * One line per old pack that has stock, or was sold, received, ordered or sent
 * since HISTORY_FROM (2025-01-01: the history that is replayed; the others are `skip`):
 *   match   → new_item_id + unit_code (a unit that item has)
 *   create  → a new product under parent_id; the old product's packs share it
 *   skip    → not carried over
 * A match is suggested only when the names agree (80 %), or one holds every
 * word of the other: two tyres of one size but different brands are not the
 * same product, and merging their stock can't be undone.
 */
import fs from "node:fs";
import { readItemWorkbook, type WorkbookLine } from "./item-workbook.js";
import { deleteMigrationRows, itemRefs, removedItems, usersOf } from "./remove-items.js";
import { clean, HISTORY_FROM, LEGACY_DB, matchFile, normalizeName, parseCsv, quote, readOld, type IdMap, type Report, type Tx } from "../context.js";

export const ITEMS_FILE = "items";
/** `checked`: who confirmed the line on the item-mapping page (web/legacy-items), and when. */
export const COLUMNS = ["old_id", "old_product", "old_name", "old_group", "old_pack", "stock", "last_price", "action", "new_item_id", "new_item_name",
  "unit_code", "factor", "parent_id", "parent_name", "note", "checked"] as const;
export type Row = Record<(typeof COLUMNS)[number], string>;

export type OldPack = {
  assign_id: number; catg_id: number | null; catg_name: string | null; grp: string | null; class_id: number | null;
  unit_name: string | null; piece_no: number | null; stock: number | null; moved: bigint; last_price: number | null;
};

export const FUEL_CLASS = 1, LUBRICANT_CLASS = 2, GAS_CLASS = 4;
/** Old class → the new top-level item a created product goes under when no group fits. */
const CLASS_TOP: Record<number, string> = { 1: "FUEL", 2: "LUBLICANT", 3: "SPARE PARTS", 4: "GAS" };

const PACK_WORD = /^(\d+B\d*[.,]?\d+(L|ML|KG)|\d+([.,]\d+)?(L|ML|LT|LTR|KG|G)|TOT|KE|B|X)$/;
/**
 * A name's words. A lubricant's size ("(5L)", "12B1L") is its pack, a unit of
 * its own, so it is left out; for gas and parts the size is the product
 * (a 12 kg cylinder is not a 35 kg one), so it stays.
 */
const words = (name: string, packsApart: boolean) =>
  new Set(normalizeName(name.replace(/[()]/g, " ")).split(" ").filter((t) => t && !(packsApart && PACK_WORD.test(t))));
function likeness(a: string, b: string, packsApart = false) {
  const x = words(a, packsApart), y = words(b, packsApart);
  // "RUBIA FLEET HD 500 15W40" is "RUBIA FLEET HD 50015W40" with a space.
  if (x.size && [...x].join("") === [...y].join("")) return { score: 1, within: true };
  if (!x.size || !y.size) return { score: 0, within: false };
  let both = 0;
  for (const t of x) if (y.has(t)) both++;
  // One name holding every word of the other is a match only if what's left says no size or code: "WIPERS 16" is not "WIPERS".
  const extra = [...x, ...y].filter((t) => !(x.has(t) && y.has(t)));
  return { score: both / (x.size + y.size - both), within: both === Math.min(x.size, y.size) && !extra.some((t) => /\d/.test(t)) };
}

/** "5L" → 5 litres, "500ML" → 0.5, "18KG" → 18 kg. */
export function sizeOf(unit: string | null) {
  const m = /^(\d+(?:[.,]\d+)?)\s*(ML|L|LT|KG)$/i.exec((unit ?? "").trim());
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  const u = m[2].toUpperCase();
  return u === "ML" ? { amount: n / 1000, kind: "L" as const } : u === "KG" ? { amount: n, kind: "KG" as const } : { amount: n, kind: "L" as const };
}
/** A new unit code's content: "3X5L" → 15 L, "16X500ML" → 8 L, "LT" → 1 L, "ML" → 0.001 L, "KG" → 1 kg. */
export function contentOf(code: string) {
  const c = code.toUpperCase();
  if (c === "LT" || c === "L") return { amount: 1, kind: "L" as const };
  if (c === "ML") return { amount: 0.001, kind: "L" as const };
  if (c === "KG") return { amount: 1, kind: "KG" as const };
  const m = /^(\d+)X(\d+(?:\.\d+)?)(ML|L|KG)$/.exec(c);
  if (!m) return null;
  const each = Number(m[2]) / (m[3] === "ML" ? 1000 : 1);
  return { amount: Number(m[1]) * each, kind: m[3] === "KG" ? ("KG" as const) : ("L" as const) };
}
/**
 * One piece of a new pack: "12X1L" → 12 of 1 L, "16X500ML" → 16 of 0.5 L. Null
 * for a unit that is no pack, and for a drum: 208X1L is a drum, not 208 bottles.
 */
function pieceOf(code: string) {
  const m = /^(\d+)X(\d+(?:\.\d+)?)(ML|L|KG)$/.exec(code.toUpperCase());
  if (!m || Number(m[1]) >= 100) return null;
  return { count: Number(m[1]), amount: Number(m[2]) / (m[3] === "ML" ? 1000 : 1), kind: m[3] === "KG" ? ("KG" as const) : ("L" as const) };
}
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
/** A new carton of the old pack's own bottle or can: old 1 × 1L and 12X1L. */
function samePiece(p: OldPack, code: string) {
  const size = sizeOf(p.unit_name), piece = pieceOf(code);
  return !!size && !!piece && piece.kind === size.kind && near(piece.amount, size.amount);
}
/** An old pack and a new unit holding the same: same pieces of the same size (12 × 1L = 12X1L), or one drum or can of the unit's whole content. */
function sameSize(p: OldPack, code: string) {
  const size = sizeOf(p.unit_name);
  if (!size) return false;
  const pieces = Number(p.piece_no) || 1;
  const piece = pieceOf(code);
  if (piece) return piece.kind === size.kind && piece.count === pieces && near(piece.amount, size.amount);
  const c = contentOf(code);
  return pieces === 1 && code.toUpperCase().includes("X") && !!c && c.kind === size.kind && near(c.amount, size.amount);
}
const show = (n: number) => String(Math.round(n * 1e6) / 1e6);

export async function oldPacks(tx: Tx) {
  return readOld<OldPack>(tx, `
    SELECT a.assign_id, c.catg_id, c.catg_name, i.item_name grp, i.class_item class_id, u.unit_name, uc.piece_no,
      st.stock, COALESCE(mv.n, 0) + COALESCE(rc.n, 0) + COALESCE(dc.n, 0) moved, pr.last_price
    FROM {old}.tbl_item_assign a
    LEFT JOIN {old}.tbl_ucateg uc ON uc.ucateg_id = a.catg_id
    LEFT JOIN {old}.tbl_categories c ON c.catg_id = uc.categ_id
    LEFT JOIN {old}.tbl_items i ON i.item_id = c.itm_id
    LEFT JOIN {old}.tbl_units u ON u.unit_id = uc.unt_id
    LEFT JOIN (SELECT iassign_id, ROUND(SUM(iquantity), 3) stock FROM {old}.tbl_item_stock WHERE iquantity <> 0 GROUP BY iassign_id) st ON st.iassign_id = a.assign_id
    LEFT JOIN (SELECT assign_id, COUNT(*) n FROM {old}.tbl_transaction WHERE status = 1 AND trans_date >= '${HISTORY_FROM}' GROUP BY assign_id) mv ON mv.assign_id = a.assign_id
    LEFT JOIN (SELECT item_assgn_id, COUNT(*) n FROM {old}.tbl_po_transaction WHERE trans_date >= '${HISTORY_FROM}' GROUP BY item_assgn_id) rc ON rc.item_assgn_id = a.assign_id
    LEFT JOIN (SELECT iAssign_Id, COUNT(*) n FROM {old}.tbl_reg_po WHERE orderDate >= '${HISTORY_FROM}' GROUP BY iAssign_Id) dc ON dc.iAssign_Id = a.assign_id
    LEFT JOIN (SELECT asgn_id, MAX(s_price) last_price FROM {old}.tbl_iSte_price WHERE p_sts = 1 AND type_id = 2 GROUP BY asgn_id) pr ON pr.asgn_id = a.assign_id
    ORDER BY i.class_item, i.item_name, c.catg_name, uc.piece_no`);
}

type Node = { id: string; name: string; depth: number; leaf: boolean; units: Array<{ code: string; factorialValue: number }>; baseCode: string | null };
async function newTree(tx: Tx): Promise<Node[]> {
  const items = await tx.item.findMany({
    select: { id: true, name: true, parentId: true, baseUnit: { select: { code: true } }, itemUnits: { select: { factorialValue: true, unit: { select: { code: true } } } } },
  });
  const byId = new Map(items.map((i) => [i.id, i]));
  const parents = new Set(items.map((i) => i.parentId).filter(Boolean));
  const depth = (id: string): number => { const p = byId.get(id)?.parentId; return p ? 1 + depth(p) : 0; };
  return items.map((i) => ({
    id: i.id, name: i.name, depth: depth(i.id), leaf: !parents.has(i.id), baseCode: i.baseUnit?.code ?? null,
    units: i.itemUnits.map((u) => ({ code: u.unit.code, factorialValue: u.factorialValue })),
  }));
}

/**
 * The new unit an old pack is counted in, and the factor. Lubricants go to the
 * unit of the same pieces × size (3X4L and 12X1L both hold 12 L but are
 * different packs); a single drum may be the same volume (1 × 208L → 208X1L);
 * then the new pack made of the same bottle or can (old 1L → 12X1L, old 5L →
 * 3X5L: the new system sells that bottle only in its carton); else the base unit.
 * Old lubricant quantities are litres, so the factor is 1 / the pack's litres.
 */
// `cartons`: for an item that already exists, whose cartons are real. A product the migration
// creates has no cartons yet: inventing one (a single 4L can → 3X4L) would be a guess.
function unitFor(p: OldPack, units: Array<{ code: string }>, baseCode: string | null, cartons = true) {
  const base = baseCode ?? units[0]?.code ?? "PC";
  if (p.class_id !== LUBRICANT_CLASS) return { code: base, factor: 1, note: "" };
  const size = sizeOf(p.unit_name);
  if (!size) return { code: base, factor: 1, note: `CHECK: old pack has no size ("${p.unit_name ?? ""}")` };
  const pieces = Number(p.piece_no) || 1;
  const pack = size.amount * pieces;
  const exactCode = `${pieces}X${p.unit_name!.toUpperCase()}`;
  // Same pieces × size; a single drum or can may also be the new unit of the same volume (1 × 208L is 208X1L),
  // but 12 × 500ML is not 24X250ML just because both hold 6 L.
  const chosen = units.find((u) => u.code.toUpperCase() === exactCode)
    ?? (pieces === 1 ? units.find((u) => { const c = contentOf(u.code); return c && c.kind === size.kind && near(c.amount, pack) && u.code.includes("X"); }) : undefined);
  if (chosen) return { code: chosen.code, factor: 1 / pack, note: `${show(pack)} ${size.kind} per ${chosen.code}` };
  // The same bottle or can, packed the way the new system holds it.
  const samePiece = !cartons ? [] : units
    .filter((u) => { const piece = pieceOf(u.code); return piece && piece.kind === size.kind && near(piece.amount, size.amount); })
    .sort((a, b) => contentOf(a.code)!.amount - contentOf(b.code)!.amount);
  if (samePiece.length) {
    const carton = samePiece[0], held = contentOf(carton.code)!.amount;
    const others = samePiece.slice(1).map((u) => u.code);
    // A single old bottle is plainly the new carton's; an old carton of another count is a different carton.
    const otherCount = pieces > 1 && pieceOf(carton.code)!.count !== pieces;
    return {
      code: carton.code, factor: 1 / held,
      note: `${others.length || otherCount ? "CHECK: " : ""}old ${pieces}×${p.unit_name} counted in ${carton.code} (${show(held)} ${size.kind} each)${others.length ? `; or ${others.join(", ")}` : ""}`,
    };
  }
  const baseContent = contentOf(base);
  if (baseContent && baseContent.kind === size.kind) {
    return { code: base, factor: 1 / baseContent.amount, note: `CHECK: no ${pieces}×${p.unit_name} pack (${show(pack)} ${size.kind}) on this item — counted in ${base}` };
  }
  return { code: base, factor: 1, note: `CHECK factor: old ${size.kind} into ${base}` };
}

export async function suggestItems(tx: Tx): Promise<Row[]> {
  const [old, tree, allUnits] = await Promise.all([oldPacks(tx), newTree(tx), tx.unit.findMany({ select: { code: true } })]);
  const products = tree.filter((t) => t.leaf && t.depth >= 2);
  const groups = tree.filter((t) => t.depth === 1);
  const tops = tree.filter((t) => t.depth === 0);
  // Every pack of one old product goes the same way: decided once per product.
  const decided = new Map<number, { item?: Node; parent?: Node; note: string }>();

  const rows = old.map((p) => {
    const row: Row = {
      old_id: String(p.assign_id), old_product: p.catg_id === null ? "" : String(p.catg_id), old_name: (p.catg_name ?? "").trim(),
      old_group: (p.grp ?? "").trim(), old_pack: `${p.piece_no ?? 1} x ${p.unit_name || "piece"}`,
      stock: p.stock === null ? "" : String(Number(p.stock)), last_price: p.last_price === null ? "" : String(p.last_price),
      action: "skip", new_item_id: "", new_item_name: "", unit_code: "", factor: "", parent_id: "", parent_name: "", note: "", checked: "",
    };
    if (p.catg_id === null) return { ...row, note: "its product no longer exists in the old system" };
    const live = (p.stock !== null && Number(p.stock) !== 0) || Number(p.moved) > 0;
    if (!live) return { ...row, note: `no stock, nothing sold, received, ordered or sent since ${HISTORY_FROM}` };

    let choice = decided.get(p.catg_id);
    if (!choice) {
      const ranked = products.map((t) => ({ t, ...likeness(row.old_name, t.name, p.class_id === LUBRICANT_CLASS) })).sort((a, b) => b.score - a.score);
      const best = ranked[0];
      if (best && (best.score >= 0.8 || (best.within && best.score >= 0.5))) {
        const notes = best.score < 1 ? [`CHECK name (${Math.round(best.score * 100)}% alike)`] : [];
        if (ranked[1] && ranked[1].score >= best.score - 0.05) notes.push(`or ${ranked[1].t.name}`);
        choice = { item: best.t, note: notes.join("; ") };
      } else {
        const group = groups.map((g) => ({ g, ...likeness(row.old_group, g.name) })).sort((a, b) => b.score - a.score)[0];
        const parent = group && group.score >= 0.5 ? group.g : tops.find((t) => t.name === CLASS_TOP[p.class_id ?? 0]);
        choice = { parent, note: [!parent ? "CHOOSE parent_id" : "", best && best.score >= 0.4 ? `closest new: ${best.t.name} (${Math.round(best.score * 100)}%)` : ""].filter(Boolean).join("; ") };
      }
      decided.set(p.catg_id, choice);
    }

    if (choice.item) {
      const unit = unitFor(p, choice.item.units, choice.item.baseCode);
      return { ...row, action: "match", new_item_id: choice.item.id, new_item_name: choice.item.name, unit_code: unit.code, factor: show(unit.factor),
        note: [choice.note, unit.note].filter(Boolean).join("; ") };
    }
    // A new product: lubricants in litres (kg for greases) with the pack as a unit when the new system has one; gas per cylinder; the rest per piece.
    const size = sizeOf(p.unit_name);
    const base = p.class_id === LUBRICANT_CLASS ? (size?.kind === "KG" ? "KG" : "LT") : p.class_id === GAS_CLASS ? "KG" : p.class_id === FUEL_CLASS ? "LT" : "PC";
    const unit = unitFor(p, allUnits, base, false);
    return { ...row, action: "create", unit_code: unit.code, factor: show(unit.factor), parent_id: choice.parent?.id ?? "", parent_name: choice.parent?.name ?? "",
      note: [choice.note, unit.note].filter(Boolean).join("; ") };
  });
  // Several old products onto one new one: right for duplicates ("N0: 90915-TD004" / "No:90915-TD004"), wrong for left/right parts. Say so.
  const into = new Map<string, Set<string>>();
  for (const r of rows) if (r.action === "match") into.set(r.new_item_id, (into.get(r.new_item_id) ?? new Set()).add(r.old_product));
  for (const r of rows) {
    const n = r.action === "match" ? into.get(r.new_item_id)!.size : 1;
    if (n > 1) r.note = [`CHECK: MERGES ${n} old products into this item`, r.note].filter(Boolean).join("; ");
  }
  return rows;
}

export function writeItems(rows: Row[]) {
  fs.writeFileSync(matchFile(ITEMS_FILE), [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => quote(r[c] ?? "")).join(","))].join("\n") + "\n");
}

export function readItems(): Row[] | null {
  const file = matchFile(ITEMS_FILE);
  if (!fs.existsSync(file)) return null;
  const [header, ...lines] = parseCsv(fs.readFileSync(file, "utf8"));
  return lines.map((l) => Object.fromEntries(COLUMNS.map((c) => [c, (l[header.indexOf(c)] ?? "").trim()])) as Row);
}

export async function migrateItems(tx: Tx, ids: IdMap, report: Report) {
  const csvRows = readItems();
  if (!csvRows) {
    writeItems(await suggestItems(tx));
    throw new Error(`Wrote scripts/legacy/matches/${ITEMS_FILE}.csv — check action, new item, unit_code and factor, then run again.`);
  }
  const units = new Map((await tx.unit.findMany({ select: { id: true, code: true } })).map((u) => [u.code.toUpperCase(), u]));
  const services = await readOld<{ catg_id: number }>(tx,
    "SELECT c.catg_id FROM {old}.tbl_categories c JOIN {old}.tbl_items i ON i.item_id = c.itm_id WHERE i.item_name LIKE '%SERVICE%'");
  const isService = new Set(services.map((s) => String(s.catg_id)));
  const table = "tbl_item_assign";
  const removed = removedItems();

  // The workbook decides every old product it lists; items.csv the rest (create / skip).
  const workbook = await readItemWorkbook();
  const packs = new Map((await oldPacks(tx)).map((p) => [String(p.assign_id), p]));
  const wbUnits = new Map((workbook ? await tx.itemUnit.findMany({
    where: { id: { in: [...new Set([...workbook.values()].flat().map((l) => l.itemUnitId))] } },
    select: { id: true, itemId: true, unit: { select: { code: true } }, item: { select: { name: true } } },
  }) : []).map((u) => [u.id, u]));
  // Every unit of the workbook's items: an old pack goes to the one of its own size.
  const itemUnitsOf = new Map<string, Array<{ id: string; code: string }>>();
  for (const u of await tx.itemUnit.findMany({ where: { itemId: { in: [...new Set([...wbUnits.values()].map((u) => u.itemId))] } }, select: { id: true, itemId: true, unit: { select: { code: true } } } })) {
    itemUnitsOf.set(u.itemId, [...(itemUnitsOf.get(u.itemId) ?? []), { id: u.id, code: u.unit.code }]);
  }
  if (workbook) {
    const products = new Set((await readOld<{ catg_id: number }>(tx, "SELECT catg_id FROM {old}.tbl_categories")).map((c) => String(c.catg_id)));
    const packed = new Set([...packs.values()].map((p) => String(p.catg_id)));
    for (const [id, [line]] of workbook) {
      if (!products.has(id)) report.reject("tbl_categories", id, `workbook row ${line.row} (${line.item} / ${line.unit}): not an old product id`);
      else if (!packed.has(id)) report.skip("tbl_categories", id, `workbook row ${line.row} (${line.item} / ${line.unit}): the old product has no pack — nothing to carry`);
    }
  }
  // A pack the review has never seen (a fresh export): the workbook may know its product; otherwise it needs a decision if it matters.
  const rows = [...csvRows];
  const reviewed = new Set(csvRows.map((r) => r.old_id));
  for (const [id, p] of packs) {
    if (reviewed.has(id)) continue;
    const live = (p.stock !== null && Number(p.stock) !== 0) || Number(p.moved) > 0;
    rows.push({
      old_id: id, old_product: p.catg_id === null ? "" : String(p.catg_id), old_name: (p.catg_name ?? "").trim(), old_group: (p.grp ?? "").trim(),
      old_pack: `${p.piece_no ?? 1} x ${p.unit_name || "piece"}`, stock: p.stock === null ? "" : String(Number(p.stock)), last_price: "",
      action: live ? "new" : "skip", new_item_id: "", new_item_name: "", unit_code: "", factor: "", parent_id: "", parent_name: "", checked: "",
      note: live ? "" : `new in this export; no stock, nothing sold, received, ordered or sent since ${HISTORY_FROM}`,
    });
  }

  const refs = await itemRefs(tx);
  const historyDone = (await tx.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT COUNT(*) n FROM \`${LEGACY_DB}\`.legacy_phase_log WHERE phase IN ('phase-4', 'phase-5')`))[0].n > 0n;
  const left = new Set<string>(); // items a remapped pack left
  for (const csvRow of rows) {
    let row = csvRow;
    const lines = workbook?.get(row.old_product);
    let line: WorkbookLine | undefined;
    if (lines) {
      const missing = lines.find((l) => !wbUnits.has(l.itemUnitId));
      if (missing) { report.reject(table, row.old_id, `workbook row ${missing.row}: item_unit_id ${missing.itemUnitId} is not an item unit in the new system`); continue; }
      const pack = packs.get(row.old_id);
      // The pack's own size among the units of the items it was put on; else the row it is on, when only one.
      // Same pack first; else a carton of the same bottle or can (a single old 1L → 12X1L, as phase 1 always did), the smallest.
      const unitsOn = (test: (u: { code: string }) => boolean) => pack ? lines.flatMap((l) =>
        (itemUnitsOf.get(wbUnits.get(l.itemUnitId)!.itemId) ?? []).filter(test).map((u) => ({ l, u }))) : [];
      let same = unitsOn((u) => sameSize(pack!, u.code));
      if (!same.length) {
        const cartons = unitsOn((u) => samePiece(pack!, u.code)).sort((a, b) => contentOf(a.u.code)!.amount - contentOf(b.u.code)!.amount);
        same = cartons.filter((c) => c.l === cartons[0]?.l).slice(0, 1);
      }
      const chosen = same.length === 1 ? { line: same[0].l, unitId: same[0].u.id }
        : same.length === 0 && lines.length === 1 ? { line: lines[0], unitId: lines[0].itemUnitId } : null;
      if (!chosen) {
        report.reject(table, row.old_id, `old product ${row.old_product} is on workbook rows ${lines.map((l) => l.row).join(", ")}: can't tell which one pack ${row.old_id} (${row.old_pack}) is — leave it on one row, or on the row of its own size`);
        continue;
      }
      line = chosen.line;
      const iu = itemUnitsOf.get(wbUnits.get(line.itemUnitId)!.itemId)!.find((u) => u.id === chosen.unitId)!;
      let factor = chosen.unitId === line.itemUnitId ? line.oldFactor : null;
      if (factor === null) {
        if (pack?.class_id !== LUBRICANT_CLASS) factor = 1;
        else {
          // Old lubricant quantities are litres (kg for greases): one new pack holds its unit's content.
          const content = contentOf(iu.code);
          if (!content) { report.reject(table, row.old_id, `workbook row ${line.row}: can't tell how many litres one ${iu.code} holds — give old_factor`); continue; }
          factor = 1 / content.amount;
        }
      }
      line = { ...line, itemUnitId: iu.id };
      row = { ...row, action: "match", new_item_id: wbUnits.get(chosen.line.itemUnitId)!.itemId, new_item_name: wbUnits.get(chosen.line.itemUnitId)!.item.name,
        unit_code: iu.code, factor: show(factor), note: `workbook row ${chosen.line.row}${chosen.unitId === chosen.line.itemUnitId ? "" : ` (its ${iu.code} unit, the pack's own size)`}` };
    } else if (workbook && row.action === "match") {
      row = { ...row, action: "new" };
    }
    if (row.action === "new") {
      report.reject(table, row.old_id, `old product ${row.old_product} "${row.old_name}" (${row.old_pack}, stock ${row.stock || 0}) is on no workbook row — `
        + `put ${row.old_product} in old_product_ids of its unit, or set create/skip for pack ${row.old_id} in items.csv`);
      continue;
    }

    if (await ids.has(table, row.old_id)) {
      const now = await ids.get(table, row.old_id);
      if (line && now && now !== line.itemUnitId) {
        // The workbook changed after this pack was mapped: move it; the migration's own rows on the old unit go and are made again.
        if (historyDone) { report.reject(table, row.old_id, `mapped to item unit ${now}; workbook row ${line.row} says ${line.itemUnitId} — history is already applied, remap by hand`); continue; }
        const { holding, migrationRows } = await usersOf(tx, refs, { Item: [], ItemUnit: [now] });
        // What was entered in the app on the old unit belongs to that unit, not to this old pack: it stays.
        await deleteMigrationRows(tx, migrationRows);
        await ids.remap(table, row.old_id, line.itemUnitId, "matched", Number(row.factor));
        const was = await tx.itemUnit.findUnique({ where: { id: now }, select: { itemId: true, item: { select: { name: true } }, unit: { select: { code: true } } } });
        if (was) left.add(was.itemId);
        report.matched();
        report.skips.push({ table, oldId: row.old_id, reason: `remapped: ${was ? `${was.item.name} / ${was.unit.code}` : now} → ${row.new_item_name} / ${row.unit_code} (workbook row ${line.row})`
          + (migrationRows.length ? `; dropped the migration's ${migrationRows.map((m) => `${m.ids.length} ${m.t}`).join(", ")} on the old unit (made again for the new one)` : "")
          + (holding.length ? `; the old unit keeps what the app entered on it (${holding.join(", ")})` : "") });
      } else report.existing();
      continue;
    }
    if (row.action === "skip") { report.skip(table, row.old_id, row.note || "skipped in items.csv"); continue; }
    const factor = Number(row.factor || "1");
    if (!(factor > 0)) { report.reject(table, row.old_id, `factor "${row.factor}" must be a number above 0`); continue; }
    const unit = units.get(row.unit_code.toUpperCase());
    if (!unit) { report.reject(table, row.old_id, `unit_code "${row.unit_code}" is not a unit in the new system`); continue; }

    const gone = removed.get(row.action === "match" ? row.new_item_id : "");
    if (gone) { report.reject(table, row.old_id, `its new item is on remove-items.csv (${gone}): map it to another unit in the workbook`); continue; }
    let itemId: string;
    if (row.action === "match") {
      const item = await tx.item.findUnique({ where: { id: row.new_item_id }, select: { id: true } });
      if (!item) { report.reject(table, row.old_id, `new_item_id ${row.new_item_id} is not an item`); continue; }
      itemId = item.id;
    } else if (row.action === "create") {
      // The old product's other packs may have created it already.
      const made = row.old_product ? await ids.get("tbl_categories", row.old_product) : undefined;
      if (made) itemId = made;
      else {
        const parent = row.parent_id ? await tx.item.findUnique({ where: { id: row.parent_id }, select: { id: true } }) : null;
        if (!parent) { report.reject(table, row.old_id, `parent_id "${row.parent_id}" is not an item`); continue; }
        // The base is the plain unit (LT, KG, PC); a pack (3X5L) becomes a unit of it below.
        const content = contentOf(unit.code);
        const base = ["PC", "KG", "LT", "ML"].includes(unit.code.toUpperCase()) ? unit : units.get(content?.kind === "KG" ? "KG" : "LT")!;
        const item = await tx.item.create({
          data: { name: clean(row.old_name) ?? `Old product ${row.old_product}`, parentId: parent.id, baseUnitId: base.id, isService: isService.has(row.old_product),
            itemUnits: { create: { unitId: base.id, factorialValue: 1 } } },
          select: { id: true },
        });
        itemId = item.id;
        if (row.old_product) await ids.set("tbl_categories", row.old_product, "Item", item.id, "created");
      }
    } else { report.reject(table, row.old_id, `action "${row.action}" — use match, create or skip`); continue; }

    let itemUnit = await tx.itemUnit.findUnique({ where: { unitId_itemId: { unitId: unit.id, itemId } }, select: { id: true } });
    if (!itemUnit) {
      // Only a unit whose size is known in the item's base can be added: the base itself, or a pack of whole base units (3X5L = 15 LT).
      const item = await tx.item.findUniqueOrThrow({ where: { id: itemId }, select: { baseUnit: { select: { id: true, code: true } } } });
      const packIn = contentOf(unit.code), baseIn = item.baseUnit ? contentOf(item.baseUnit.code) : null;
      const size = item.baseUnit?.id === unit.id ? 1 : packIn && baseIn && packIn.kind === baseIn.kind ? packIn.amount / baseIn.amount : NaN;
      if (!Number.isInteger(Math.round(size * 1e9) / 1e9) || size < 1) {
        report.reject(table, row.old_id, `${row.new_item_name || row.old_name} has no ${row.unit_code} unit and its size can't be worked out — add it in the app`);
        continue;
      }
      itemUnit = await tx.itemUnit.create({ data: { itemId, unitId: unit.id, factorialValue: Math.round(size) }, select: { id: true } });
    }
    await ids.set(table, row.old_id, "ItemUnit", itemUnit.id, row.action === "create" ? "created" : "matched", factor);
    if (row.action === "create") report.created(); else report.matched();
  }

  // An item phase 1 created that no old pack maps to any more (the workbook sent them to an existing item): a duplicate now.
  const made = await ids.all("tbl_categories");
  for (const itemId of left) {
    const products = [...made].filter(([, v]) => v.newId === itemId).map(([k]) => k);
    if (!products.length) continue; // an item that was already in the new system stays
    const units = (await tx.itemUnit.findMany({ where: { itemId }, select: { id: true } })).map((u) => u.id);
    const still = units.length ? await tx.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*) n FROM \`${LEGACY_DB}\`.legacy_id_map WHERE old_table = '${table}' AND new_id IN (${units.map(() => "?").join(",")})`, ...units) : [{ n: 0n }];
    if (still[0].n > 0n) continue;
    const item = await tx.item.findUnique({ where: { id: itemId }, select: { name: true } });
    const { holding, migrationRows } = await usersOf(tx, refs, { Item: [itemId], ItemUnit: units });
    if (holding.length) { report.reject("Item", itemId, `${item?.name}: created by phase 1, no old pack maps to it now, but kept — used by ${holding.join(", ")}`); continue; }
    await deleteMigrationRows(tx, migrationRows);
    await tx.$executeRawUnsafe(`DELETE FROM \`${LEGACY_DB}\`.legacy_id_map WHERE new_id IN (${[itemId, ...units].map(() => "?").join(",")})`, itemId, ...units);
    await tx.itemUnit.deleteMany({ where: { itemId } });
    await tx.item.delete({ where: { id: itemId } });
    report.skips.push({ table: "Item", oldId: itemId, reason: `${item?.name}: created by phase 1 for old product ${products.join(", ")}, which the workbook now maps to an existing item — deleted` });
  }

}
