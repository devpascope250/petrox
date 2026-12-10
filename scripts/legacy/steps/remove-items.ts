/**
 * Phase 1, before items — new-system items to delete, with all their units, listed in
 * matches/remove-items.csv (item_id, name, reason). Duplicates the catalogue should not keep.
 *
 * An item is deleted only when nothing a person entered uses it or its units: every row
 * pointing at them (found from the database's own foreign keys) must be one the migration
 * itself created, and those go with it, their map rows too. Anything else stops that item,
 * rejected with what holds it. An old id that was mapped to the item or a unit loses that
 * mapping (listed), and the items step never maps to a listed item again: map that old item
 * to the right unit in the workbook instead.
 */
import fs from "node:fs";
import { LEGACY_DB, matchFile, parseCsv, type IdMap, type Report, type Tx } from "../context.js";

export const REMOVE_ITEMS_FILE = "remove-items";

/** Item ids the catalogue must not keep — the items step refuses to map to them. */
export function removedItems(): Map<string, string> {
  const file = matchFile(REMOVE_ITEMS_FILE);
  if (!fs.existsSync(file)) return new Map();
  const [head, ...rows] = parseCsv(fs.readFileSync(file, "utf8")).filter((r) => r.some((c) => c.trim()));
  const at = (k: string) => head.indexOf(k);
  return new Map(rows.map((r) => [r[at("item_id")].trim(), `${r[at("name")]}: ${r[at("reason")]}`]));
}

type Ref = { t: string; c: string; ref: string; pk: string | null };
/** Every foreign key pointing at Item or ItemUnit, with the referencing table's single-column key. */
export async function itemRefs(tx: Tx) {
  return tx.$queryRawUnsafe<Ref[]>(`
    SELECT k.table_name t, k.column_name c, k.referenced_table_name ref,
      (SELECT MIN(p.column_name) FROM information_schema.key_column_usage p WHERE p.table_schema = k.table_schema
         AND p.table_name = k.table_name AND p.constraint_name = 'PRIMARY'
         HAVING COUNT(*) = 1) pk
    FROM information_schema.key_column_usage k
    WHERE k.table_schema = DATABASE() AND k.referenced_table_name IN ('Item', 'ItemUnit') AND k.referenced_column_name = 'id'`);
}

/**
 * Who uses these items / item units, ItemUnit's own link to its item aside: `holding` says what
 * a person entered in the app (or can't be told apart), `migrationRows` what the migration made.
 */
export async function usersOf(tx: Tx, refs: Ref[], targets: { Item: string[]; ItemUnit: string[] }) {
  const madeByMigration = async (ids: string[]) => new Set((ids.length ? await tx.$queryRawUnsafe<{ new_id: string }[]>(
    `SELECT new_id FROM \`${LEGACY_DB}\`.legacy_id_map WHERE action = 'created' AND new_id IN (${ids.map(() => "?").join(",")})`, ...ids) : []).map((r) => r.new_id));
  const holding: string[] = [];
  const migrationRows: Array<{ t: string; pk: string; ids: string[] }> = [];
  for (const r of refs) {
    if (r.t === "ItemUnit" && r.c === "itemId") continue;
    const list = targets[r.ref as "Item" | "ItemUnit"];
    if (!list.length) continue;
    // A table with no single-column key cannot be told apart from what a person entered: it holds the item.
    const key = r.pk ?? r.c;
    const rows = (await tx.$queryRawUnsafe<{ id: string }[]>(
      `SELECT CAST(\`${key}\` AS CHAR) id FROM \`${r.t}\` WHERE \`${r.c}\` IN (${list.map(() => "?").join(",")})`, ...list)).map((x) => x.id);
    if (!rows.length) continue;
    if (!r.pk) { holding.push(`${rows.length} ${r.t} row(s)`); continue; }
    if (r.t === "Item") { holding.push(`${rows.length} item(s) under it`); continue; }
    const mine = await madeByMigration(rows);
    const others = rows.filter((id) => !mine.has(id));
    if (others.length) holding.push(`${others.length} ${r.t} row(s) entered in the app`);
    else migrationRows.push({ t: r.t, pk: r.pk, ids: rows });
  }
  return { holding, migrationRows };
}

/** Delete rows the migration made, with their map rows (the step that made them makes them again for the new mapping). */
export async function deleteMigrationRows(tx: Tx, rows: Array<{ t: string; pk: string; ids: string[] }>) {
  for (const { t, pk, ids } of rows) {
    await tx.$executeRawUnsafe(`DELETE FROM \`${t}\` WHERE \`${pk}\` IN (${ids.map(() => "?").join(",")})`, ...ids);
    await tx.$executeRawUnsafe(`DELETE FROM \`${LEGACY_DB}\`.legacy_id_map WHERE new_id IN (${ids.map(() => "?").join(",")})`, ...ids);
  }
}

export async function removeItems(tx: Tx, _ids: IdMap, report: Report) {
  const refs = await itemRefs(tx);
  for (const [itemId, label] of removedItems()) {
    const item = await tx.item.findUnique({ where: { id: itemId }, select: { id: true, name: true } });
    if (!item) { report.existing(); continue; }
    const units = (await tx.itemUnit.findMany({ where: { itemId }, select: { id: true } })).map((u) => u.id);
    const { holding, migrationRows } = await usersOf(tx, refs, { Item: [itemId], ItemUnit: units });
    if (holding.length) { report.reject("Item", itemId, `${label} — not deleted, still used by ${holding.join(", ")}`); continue; }

    await deleteMigrationRows(tx, migrationRows);
    const all = [itemId, ...units];
    const unmapped = await tx.$queryRawUnsafe<{ old_table: string; old_id: string }[]>(
      `SELECT old_table, old_id FROM \`${LEGACY_DB}\`.legacy_id_map WHERE new_id IN (${all.map(() => "?").join(",")})`, ...all);
    await tx.$executeRawUnsafe(`DELETE FROM \`${LEGACY_DB}\`.legacy_id_map WHERE new_id IN (${all.map(() => "?").join(",")})`, ...all);
    await tx.itemUnit.deleteMany({ where: { itemId } });
    await tx.item.delete({ where: { id: itemId } });
    report.counts.created++;
    report.skips.push({ table: "Item", oldId: itemId, reason: `${label} — deleted with ${units.length} unit(s)`
      + (migrationRows.length ? `, and the migration's own ${migrationRows.map((m) => `${m.ids.length} ${m.t}`).join(", ")}` : "")
      + (unmapped.length ? `; no longer mapped: ${unmapped.map((u) => `${u.old_table} ${u.old_id}`).join(", ")} (map it in the workbook)` : "") });
  }
}
