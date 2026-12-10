/**
 * tbl_supplier → Supplier, reviewed through matches/suppliers.csv.
 *
 * The new database already has the fuel importers; the old one mostly has
 * the shop's (spare parts, lubricants). A suggestion is `match` only when the
 * names agree, and "check" when only the first word does (ORYX Energies vs
 * Oryx). "Opening Stock" and "from <site>" were never suppliers — they were
 * how the old system recorded opening stock and returns — so they are `skip`.
 * Every supplier created is LOCAL; the type can be changed in the app.
 */
import { clean, normalizeName, readMatches, readOld, writeMatches, type IdMap, type MatchRow, type Report, type Tx } from "../context.js";

type OldSupplier = { supplier_id: number; sup_name: string; sup_phone: number | null; email: string | null; sup_address: string | null; status: number };

export const SUPPLIERS_FILE = "suppliers";
const NOT_SUPPLIERS = /^(OPENING STOCK|FROM \w+)$/;
const firstWord = (name: string) => normalizeName(name).split(" ")[0];

export async function suggestSuppliers(tx: Tx): Promise<MatchRow[]> {
  const [old, existing] = await Promise.all([
    readOld<OldSupplier>(tx, "SELECT supplier_id, sup_name, sup_phone, email, sup_address, status FROM {old}.tbl_supplier ORDER BY sup_name"),
    tx.supplier.findMany({ select: { id: true, name: true } }),
  ]);
  return old.map((s) => {
    const base = { old_id: String(s.supplier_id), old_name: s.sup_name.trim(), new_id: "", new_name: "", note: "" };
    const key = normalizeName(s.sup_name);
    if (NOT_SUPPLIERS.test(key)) return { ...base, action: "skip", note: "not a supplier: opening stock / transfer from a site" };
    const same = existing.find((e) => normalizeName(e.name) === key);
    if (same) return { ...base, action: "match", new_id: same.id, new_name: same.name, note: "same name" };
    const alike = existing.filter((e) => firstWord(e.name) === firstWord(s.sup_name));
    if (alike.length === 1) return { ...base, action: "match", new_id: alike[0].id, new_name: alike[0].name, note: "CHECK: only the first word agrees" };
    return { ...base, action: "create", note: alike.length ? `CHECK: could be ${alike.map((a) => a.name).join(" / ")}` : "" };
  });
}

export async function migrateSuppliers(tx: Tx, ids: IdMap, report: Report) {
  const matches = readMatches(SUPPLIERS_FILE);
  if (!matches) {
    writeMatches(SUPPLIERS_FILE, await suggestSuppliers(tx));
    throw new Error(`Wrote scripts/legacy/matches/${SUPPLIERS_FILE}.csv — check the action column, then run again.`);
  }
  const old = new Map((await readOld<OldSupplier>(tx, "SELECT supplier_id, sup_name, sup_phone, email, sup_address, status FROM {old}.tbl_supplier"))
    .map((s) => [String(s.supplier_id), s]));
  const local = await tx.supplierType.findFirst({ where: { type: "LOCAL" }, select: { id: true } });
  if (!local) throw new Error("The new database has no LOCAL supplier type");

  for (const row of matches) {
    const s = old.get(row.old_id);
    if (!s) { report.reject("tbl_supplier", row.old_id, "in the CSV but not in the old database"); continue; }
    if (await ids.has("tbl_supplier", row.old_id)) { report.existing(); continue; }
    if (row.action === "skip") { report.skip("tbl_supplier", row.old_id, row.note || "skipped in suppliers.csv"); continue; }
    if (row.action === "central") { report.reject("tbl_supplier", row.old_id, "central is for sites only"); continue; }
    if (row.action === "credit") { report.reject("tbl_supplier", row.old_id, "credit is for accounts only"); continue; }
    if (row.action === "match") {
      const target = await tx.supplier.findUnique({ where: { id: row.new_id }, select: { id: true } });
      if (!target) { report.reject("tbl_supplier", row.old_id, `new_id ${row.new_id} is not a supplier`); continue; }
      await ids.set("tbl_supplier", row.old_id, "Supplier", target.id, "matched");
      report.matched();
      continue;
    }
    const created = await tx.supplier.create({
      data: {
        name: s.sup_name.trim(),
        phone: s.sup_phone ? String(s.sup_phone) : null,
        email: clean(s.email),
        address: clean(s.sup_address),
        supplierTypeId: local.id,
        status: s.status === 1 ? "active" : "inactive",
      },
      select: { id: true },
    });
    await ids.set("tbl_supplier", row.old_id, "Supplier", created.id, "created");
    report.created();
  }
}
