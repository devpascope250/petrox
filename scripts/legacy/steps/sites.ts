/**
 * tbl_sites → TblSite.
 *
 * The new database already has 8 sites, so every old site goes through
 * matches/sites.csv: `match` an existing site, `create` a new one, `skip` it,
 * or `central` — CENTRAL STOCK (site 1) is not a site in the new system: it is
 * LubBay's central level, so its stock lands there, not on a TblSite.
 *
 * Old status: 1 = working, 2 = closed, 0 = test.
 */
import { clean, normalizeName, readMatches, writeMatches, readOld, type IdMap, type MatchRow, type Report, type Tx } from "../context.js";

type OldSite = { site_id: number; site_name: string; site_phone: string | null; site_address: string | null; status: number };

export const SITES_FILE = "sites";
/** The marker legacy_id_map keeps for the central stock: it has no TblSite row. */
export const CENTRAL = "central";

const siteKey = (name: string) => normalizeName(name).replace(/\bRUB\b/g, "LUB");

export async function suggestSites(tx: Tx): Promise<MatchRow[]> {
  const [old, existing] = await Promise.all([
    readOld<OldSite>(tx, "SELECT site_id, site_name, site_phone, site_address, status FROM {old}.tbl_sites ORDER BY site_id"),
    tx.tblSite.findMany({ select: { id: true, name: true } }),
  ]);
  const byKey = new Map(existing.map((s) => [siteKey(s.name), s]));
  return old.map((site) => {
    const base = { old_id: String(site.site_id), old_name: site.site_name, new_id: "", new_name: "", note: "" };
    if (site.site_id === 1) return { ...base, action: "central", note: "central stock, not a site" };
    if (site.status === 0) return { ...base, action: "skip", note: "test site" };
    const hit = byKey.get(siteKey(site.site_name));
    if (hit) return { ...base, action: "match", new_id: hit.id, new_name: hit.name, note: "same name" };
    return { ...base, action: "create", note: site.status === 2 ? "closed in old system: created inactive" : "not in new system" };
  });
}

export async function migrateSites(tx: Tx, ids: IdMap, report: Report) {
  const matches = readMatches(SITES_FILE);
  if (!matches) {
    writeMatches(SITES_FILE, await suggestSites(tx));
    throw new Error(`Wrote scripts/legacy/matches/${SITES_FILE}.csv — check the action column, then run again.`);
  }
  const old = new Map((await readOld<OldSite>(tx, "SELECT site_id, site_name, site_phone, site_address, status FROM {old}.tbl_sites"))
    .map((s) => [String(s.site_id), s]));

  for (const row of matches) {
    const site = old.get(row.old_id);
    if (!site) { report.reject("tbl_sites", row.old_id, "in the CSV but not in the old database"); continue; }
    if (await ids.has("tbl_sites", row.old_id)) { report.existing(); continue; }

    if (row.action === "skip") { report.skip("tbl_sites", row.old_id, row.note || "skipped in sites.csv"); continue; }
    if (row.action === "credit") { report.reject("tbl_sites", row.old_id, "credit is for accounts only"); continue; }
    if (row.action === "central") { await ids.set("tbl_sites", row.old_id, "central", CENTRAL, "central"); report.matched(); continue; }
    if (row.action === "match") {
      const target = await tx.tblSite.findUnique({ where: { id: row.new_id }, select: { id: true } });
      if (!target) { report.reject("tbl_sites", row.old_id, `new_id ${row.new_id} is not a site`); continue; }
      await ids.set("tbl_sites", row.old_id, "TblSite", target.id, "matched");
      report.matched();
      continue;
    }
    const created = await tx.tblSite.create({
      data: {
        name: site.site_name.trim(),
        phone: clean(site.site_phone),
        address: clean(site.site_address),
        status: site.status === 1 ? "active" : "inactive",
      },
      select: { id: true },
    });
    await ids.set("tbl_sites", row.old_id, "TblSite", created.id, "created");
    report.created();
  }
}
