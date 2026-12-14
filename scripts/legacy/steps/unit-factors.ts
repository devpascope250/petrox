/**
 * Phase 1, before items — item units whose factorialValue is wrong in the new catalogue,
 * listed in matches/unit-factors.csv (item_unit_id, item, unit, wrong, right, reason, right_unit).
 * `right_unit` (a unit code, optional) also changes what the unit is: a 500 mL bottle set up as
 * ML = 500 on an item counted in millilitres becomes LT = 1 when the item is put in litres.
 * History is converted with these factors (litres → packs), so a wrong one would shrink or
 * swell every old quantity of that pack.
 *
 * A unit is corrected only while it still holds the listed wrong value and nothing entered in
 * the app uses it, prices aside (a price is per pack, whatever the pack holds).
 * Already right → done; any other value or app data on it → rejected, for a person to decide.
 */
import fs from "node:fs";
import { matchFile, parseCsv, type IdMap, type Report, type Tx } from "../context.js";
import { itemRefs, usersOf } from "./remove-items.js";

const PRICE_TABLES = new Set(["ItemPrice", "LubBayOrderPrice", "SiteItemPrice"]);

export async function fixUnitFactors(tx: Tx, _ids: IdMap, report: Report) {
  const file = matchFile("unit-factors");
  if (!fs.existsSync(file)) return;
  const [head, ...rows] = parseCsv(fs.readFileSync(file, "utf8"));
  const at = (k: string) => head.indexOf(k);
  const refs = await itemRefs(tx);
  for (const r of rows) {
    const id = r[at("item_unit_id")].trim(), wrong = Number(r[at("wrong")]), right = Number(r[at("right")]);
    const label = `${r[at("item")]} / ${r[at("unit")]}`;
    const rightUnit = at("right_unit") >= 0 ? (r[at("right_unit")] ?? "").trim() : "";
    const unit = await tx.itemUnit.findUnique({ where: { id }, select: { factorialValue: true, itemId: true, unit: { select: { code: true } } } });
    if (!unit) { report.reject("ItemUnit", id, `${label}: not in the new system`); continue; }
    if (unit.factorialValue === right && (!rightUnit || unit.unit.code === rightUnit)) { report.existing(); continue; }
    if (unit.factorialValue !== wrong) { report.reject("ItemUnit", id, `${label}: factor is ${unit.factorialValue}, expected ${wrong} — left as is`); continue; }
    // A price is per unit as sold (one carton), whatever it holds: only stock and movements depend on the factor.
    const { holding } = await usersOf(tx, refs.filter((x) => !PRICE_TABLES.has(x.t)), { Item: [], ItemUnit: [id] });
    if (holding.length) { report.reject("ItemUnit", id, `${label}: used by ${holding.join(", ")} — correct it in the app`); continue; }
    let unitId: string | undefined;
    if (rightUnit) {
      const target = await tx.unit.findFirst({ where: { code: rightUnit }, select: { id: true } });
      if (!target) { report.reject("ItemUnit", id, `${label}: no unit ${rightUnit}`); continue; }
      const taken = await tx.itemUnit.findFirst({ where: { itemId: unit.itemId, unitId: target.id, NOT: { id } }, select: { id: true } });
      if (taken) { report.reject("ItemUnit", id, `${label}: the item already has a ${rightUnit} unit`); continue; }
      unitId = target.id;
    }
    await tx.itemUnit.update({ where: { id }, data: { factorialValue: right, ...(unitId ? { unitId } : {}) } });
    report.matched();
    report.skips.push({ table: "ItemUnit", oldId: id, reason: `${label}: factor ${wrong} → ${right}${unitId ? `, now ${rightUnit}` : ""} (${r[at("reason")]})` });
  }
}
