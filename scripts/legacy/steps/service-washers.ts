/**
 * Who did each bay service, and their part: the old tbl_provided_services.provider
 * (a JSON list of user ids, or one bare id) → LubBaySaleWasher on the service's
 * line, and serve_charges (the washer part, in money, for all of them together)
 * → LubBaySaleLine.washerShare. Each old service became its own SRV- sale with
 * one line. A line that already has washers or a part is left as it is.
 */
import { randomUUID } from "node:crypto";
import { readOld, type IdMap, type Report, type Tx } from "../context.js";

const table = "tbl_provided_services";

/** `["2538","2645"]`, `283`, `0`, `` → user ids. */
export function providersOf(raw: string | null): string[] {
  if (!raw) return [];
  const ids = raw.match(/\d+/g) ?? [];
  return [...new Set(ids.filter((id) => Number(id) > 0))];
}

export async function migrateServiceWashers(tx: Tx, ids: IdMap, report: Report) {
  const [sales, users] = await Promise.all([ids.all(table), ids.all("tbl_users")]);
  const rows = await readOld<{ id: number; provider: string | null; share: number | null }>(
    tx, `SELECT pserve_id id, provider, serve_charges share FROM {old}.${table} ORDER BY pserve_id`);
  const saleIds = rows.map((r) => sales.get(String(r.id))?.newId).filter((v): v is string => Boolean(v));
  const lines = new Map<string, { id: string; washerShare: unknown; washers: number }>();
  for (let i = 0; i < saleIds.length; i += 2000) {
    const found = await tx.lubBaySaleLine.findMany({
      where: { saleId: { in: saleIds.slice(i, i + 2000) }, isService: true },
      select: { id: true, saleId: true, washerShare: true, _count: { select: { washers: true } } },
    });
    for (const line of found) lines.set(line.saleId, { id: line.id, washerShare: line.washerShare, washers: line._count.washers });
  }

  const washers: Array<{ id: string; lineId: string; userId: string }> = [];
  const byShare = new Map<string, string[]>();
  let unknownUsers = 0, none = 0;
  for (const r of rows) {
    const saleId = sales.get(String(r.id))?.newId;
    if (!saleId) continue; // not carried over: the services step says why
    const line = lines.get(saleId);
    if (!line) { report.skip(table, r.id, "its sale has no service line"); continue; }
    if (line.washers > 0 || line.washerShare !== null) { report.existing(); continue; }
    const people = providersOf(r.provider);
    if (!people.length) none++;
    for (const old of people) {
      const userId = users.get(old)?.newId;
      if (!userId) { unknownUsers++; report.skip(table, r.id, `washer ${old} was not carried over`); continue; }
      washers.push({ id: randomUUID(), lineId: line.id, userId });
    }
    const share = Number(r.share ?? 0);
    if (share > 0) {
      const key = share.toFixed(2);
      byShare.set(key, [...(byShare.get(key) ?? []), line.id]);
    }
    report.created();
  }
  for (let i = 0; i < washers.length; i += 2000) await tx.lubBaySaleWasher.createMany({ data: washers.slice(i, i + 2000), skipDuplicates: true });
  for (const [share, lineIds] of byShare) {
    for (let i = 0; i < lineIds.length; i += 2000) {
      await tx.lubBaySaleLine.updateMany({ where: { id: { in: lineIds.slice(i, i + 2000) } }, data: { washerShare: share } });
    }
  }
  const shared = [...byShare.values()].reduce((n, l) => n + l.length, 0);
  report.skips.unshift({ table, oldId: "summary", reason: `${washers.length} washers named on services, ${shared} services with a washer part; ${none} with no washer, ${unknownUsers} washers not carried over` });
}
