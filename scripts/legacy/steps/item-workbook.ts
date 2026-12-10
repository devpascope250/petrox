/**
 * matches/old-items-to-new-units.xlsx — the reviewed mapping of old products onto the new
 * system's item units. It is kept with the migration and read on every run, so a fresh
 * export of the old database maps the same way.
 *
 * Sheet "New item units": one row per new item × unit (`item_unit_id`). `old_product_ids`
 * lists the old products (tbl_categories.catg_id, the "product_id" of sheet "Old items")
 * that become that item. Each old pack goes to the unit of that item holding the same
 * (pieces × size, e.g. old 12 × 1L → 12X1L); a pack no unit of the item matches goes to
 * the row's own unit. A product may sit on several rows (one per pack size). `old_factor`,
 * when given, replaces the computed factor (old quantity × factor = new quantity).
 *
 * An old product on no row is decided by matches/items.csv as before (`create` makes a new
 * item for it, `skip` leaves it); a `match` there onto an existing item is no longer
 * followed: that is the workbook's job, so the pack is rejected until the product is put
 * on a row or set to create/skip.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { MATCH_DIR } from "../context.js";

const require = createRequire(import.meta.url);
const ExcelJS = require("exceljs") as typeof import("exceljs");

export const ITEM_WORKBOOK = path.join(MATCH_DIR, "old-items-to-new-units.xlsx");
const SHEET = "New item units";

export type WorkbookLine = { row: number; itemUnitId: string; item: string; unit: string; oldFactor: number | null };

const text = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    const o = v as { result?: unknown; text?: unknown; richText?: Array<{ text: string }> };
    if (o.richText) return o.richText.map((t) => t.text).join("");
    return text(o.result ?? o.text ?? "");
  }
  return String(v).trim();
};

/** Old product id → the workbook rows it is on. Null when the workbook is absent. Throws on a malformed sheet. */
export async function readItemWorkbook(): Promise<Map<string, WorkbookLine[]> | null> {
  if (!fs.existsSync(ITEM_WORKBOOK)) return null;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(ITEM_WORKBOOK);
  const ws = wb.getWorksheet(SHEET);
  if (!ws) throw new Error(`${ITEM_WORKBOOK}: no sheet "${SHEET}"`);
  const head = (ws.getRow(1).values as unknown[]).map(text);
  const col = (name: string) => {
    const i = head.indexOf(name);
    if (i < 1) throw new Error(`${ITEM_WORKBOOK}: sheet "${SHEET}" has no column "${name}"`);
    return i;
  };
  const cId = col("item_unit_id"), cItem = col("item"), cUnit = col("unit"), cIds = col("old_product_ids"), cFactor = col("old_factor");

  const byProduct = new Map<string, WorkbookLine[]>();
  const problems: string[] = [];
  ws.eachRow((r, n) => {
    if (n === 1) return;
    const ids = text(r.getCell(cIds).value).split(/[,;\s]+/).filter(Boolean);
    if (!ids.length) return;
    const itemUnitId = text(r.getCell(cId).value);
    const f = text(r.getCell(cFactor).value);
    const oldFactor = f ? Number(f) : null;
    if (!itemUnitId) problems.push(`row ${n}: old_product_ids without an item_unit_id`);
    if (oldFactor !== null && !(oldFactor > 0)) problems.push(`row ${n}: old_factor "${f}" must be a number above 0`);
    const line = { row: n, itemUnitId, item: text(r.getCell(cItem).value), unit: text(r.getCell(cUnit).value), oldFactor };
    for (const id of ids) {
      if (!/^\d+$/.test(id)) { problems.push(`row ${n}: "${id}" is not an old product id`); continue; }
      const lines = byProduct.get(id) ?? [];
      if (lines.some((l) => l.itemUnitId === itemUnitId)) problems.push(`row ${n}: old product ${id} is twice on this item unit`);
      byProduct.set(id, [...lines, line]);
    }
  });
  if (problems.length) throw new Error(`${ITEM_WORKBOOK}:\n  ${problems.join("\n  ")}`);
  return byProduct;
}
