/**
 * Phase 1, before items — units the old packs need and the new catalogue lacks,
 * listed in matches/units.csv (code, name, reason). Units live in the catalogue,
 * not the seed, so a fresh database has only what was typed in the app.
 *
 * Why: a pack's stock is counted in the base measure on the pack itself and the
 * base unit never holds stock (rule of 2026-12-10). An old pack with no unit of
 * its size (RUBIS 4 × 5 L) was counted in LT; with its unit here, items.csv
 * names it and the items step adds it to the product at its size (4X5L = 20 L).
 *
 * Added only when no unit has that code; never renamed or changed.
 */
import fs from "node:fs";
import { matchFile, parseCsv, type IdMap, type Report, type Tx } from "../context.js";

export async function migrateUnits(tx: Tx, _ids: IdMap, report: Report) {
  const file = matchFile("units");
  if (!fs.existsSync(file)) return;
  const [head, ...rows] = parseCsv(fs.readFileSync(file, "utf8"));
  const at = (k: string) => head.indexOf(k);
  const existing = new Set((await tx.unit.findMany({ select: { code: true } })).map((u) => u.code.toUpperCase()));
  for (const r of rows) {
    const code = r[at("code")]?.trim(), name = r[at("name")]?.trim();
    if (!code) continue;
    if (!name) { report.reject("Unit", code, "no name"); continue; }
    if (existing.has(code.toUpperCase())) { report.existing(); continue; }
    await tx.unit.create({ data: { code, name } });
    existing.add(code.toUpperCase());
    report.created();
    report.skips.push({ table: "Unit", oldId: code, reason: `added ${code} (${name}): ${r[at("reason")] ?? ""}` });
  }
}
