/**
 * Day sign-off history (Modification sells report). The old system marked
 * each bay sale and service `published` once its site published the day, and
 * logged central's returns in tbl_approval_logs. Here, per site and day with
 * bay sales carried over:
 * - every old row of the day published → LubBayDay approved (its sales were
 *   carried over approved);
 * - some not published (the last days) → left open, for the site to publish;
 * - each return logged for a bay site → a `returned` event with its comment
 *   (a day still open with a return becomes `returned`).
 * Returns logged for forecourts belong to their own flow and are left out.
 * A site and day already signed off here is left as it is.
 */
import { randomUUID } from "node:crypto";
import { readOld, type IdMap, type Report, type Tx } from "../context.js";

const key = (siteId: string, day: string) => `${siteId}|${day}`;

export async function migrateDaySignoff(tx: Tx, ids: IdMap, report: Report) {
  const [sites, users] = await Promise.all([ids.all("tbl_sites"), ids.all("tbl_users")]);
  const actor = await tx.user.findFirst({ where: { role: { name: "System Administrator" } }, orderBy: { createdAt: "asc" }, select: { id: true } });
  if (!actor) throw new Error("No System Administrator to record the migration under");

  // Where bay sales were carried over, by site and day.
  const sold = await tx.lubBaySale.groupBy({ by: ["siteId", "saleDate"], _count: { _all: true } });
  const days = new Map<string, { siteId: string; day: string }>();
  for (const row of sold) {
    const day = row.saleDate.toISOString().slice(0, 10);
    days.set(key(row.siteId, day), { siteId: row.siteId, day });
  }
  const existing = new Set((await tx.lubBayDay.findMany({ select: { siteId: true, day: true } })).map((d) => key(d.siteId, d.day.toISOString().slice(0, 10))));

  // Whether every old row of the day was published.
  const flags = await readOld<{ site: string; day: string; rows: number; unpublished: number }>(tx, `
    SELECT site, day, SUM(n) \`rows\`, SUM(unpub) unpublished FROM (
      SELECT site_id site, DATE_FORMAT(trans_date, '%Y-%m-%d') day, COUNT(*) n, SUM(published IS NULL OR published = 0) unpub FROM {old}.tbl_transaction GROUP BY 1, 2
      UNION ALL
      SELECT site_id, DATE_FORMAT(due_date, '%Y-%m-%d'), COUNT(*), SUM(published IS NULL OR published = 0) FROM {old}.tbl_provided_services GROUP BY 1, 2
    ) t GROUP BY site, day`);
  const published = new Map<string, boolean>();
  /** The bays and the car wash sign their day off: sites that sell no fuel. A forecourt's published flag was its fuel day. */
  const pumps = new Set((await tx.fuelSale.findMany({ distinct: ["siteId"], select: { siteId: true } })).map((p) => p.siteId));
  const signing = new Set<string>();
  for (const f of flags) {
    const siteId = sites.get(String(f.site))?.newId;
    if (!siteId) continue;
    published.set(key(siteId, f.day), Number(f.unpublished) === 0);
    if (!pumps.has(siteId)) signing.add(siteId);
  }

  const rows: Array<{ id: string; siteId: string; day: Date; status: "approved" | "returned"; comment: string | null; createdAt: Date; updatedAt: Date }> = [];
  const byKey = new Map<string, (typeof rows)[number]>();
  let open = 0, never = 0;
  for (const [k, d] of days) {
    if (existing.has(k)) { report.existing(); continue; }
    if (!signing.has(d.siteId)) { never++; continue; }
    if (!published.get(k)) { open++; continue; }
    const row = { id: randomUUID(), siteId: d.siteId, day: new Date(`${d.day}T00:00:00Z`), status: "approved" as const, comment: null, createdAt: new Date(), updatedAt: new Date() };
    rows.push(row); byKey.set(k, row);
  }

  const logs = await readOld<{ id: number; site: string; by: string; comments: string | null; at: string | null; day: string | null }>(tx, `
    SELECT approval_log_id id, site_id site, approved_by \`by\`, comments, DATE_FORMAT(COALESCE(return_date, date_created), '%Y-%m-%d %H:%i:%s') at,
      DATE_FORMAT(reported_date, '%Y-%m-%d') day
    FROM {old}.tbl_approval_logs WHERE action_type = 'Rejected' ORDER BY approval_log_id`);
  const events: Array<{ id: string; dayId: string; action: "returned"; comment: string | null; userId: string; at: Date }> = [];
  let forecourt = 0, duplicates = 0;
  const seen = new Set<string>();
  for (const log of logs) {
    const siteId = sites.get(String(log.site))?.newId;
    if (!siteId || !log.day) { report.skip("tbl_approval_logs", log.id, siteId ? "no day on the return" : `site ${log.site} was not carried over`); continue; }
    const k = key(siteId, log.day);
    if (!days.has(k) || !signing.has(siteId)) { forecourt++; continue; }
    if (existing.has(k)) { report.existing(); continue; }
    let row = byKey.get(k);
    if (!row) {
      row = { id: randomUUID(), siteId, day: new Date(`${log.day}T00:00:00Z`), status: "returned", comment: null, createdAt: new Date(), updatedAt: new Date() };
      rows.push(row); byKey.set(k, row);
    }
    const comment = log.comments?.trim() || null;
    row.comment = comment;
    // The old log often wrote the same return several times over.
    const twin = `${row.id}|${log.by}|${comment}|${log.at}`;
    if (seen.has(twin)) { duplicates++; continue; }
    seen.add(twin);
    events.push({ id: randomUUID(), dayId: row.id, action: "returned", comment, userId: users.get(String(log.by))?.newId ?? actor.id, at: log.at ? new Date(`${log.at.replace(" ", "T")}+02:00`) : new Date() });
  }

  for (let i = 0; i < rows.length; i += 2000) await tx.lubBayDay.createMany({ data: rows.slice(i, i + 2000) });
  for (let i = 0; i < events.length; i += 2000) await tx.lubBayDayEvent.createMany({ data: events.slice(i, i + 2000) });
  report.counts.created += rows.length;
  const approved = rows.filter((r) => r.status === "approved").length;
  report.skips.unshift({
    table: "tbl_approval_logs", oldId: "summary",
    reason: `${approved} days approved, ${rows.length - approved} returned and not yet published again, ${open} left open (not published in the old system), ${never} days of sites that never signed off (forecourts) left open; ${events.length} returns carried over (${duplicates} repeats of the same return merged), ${forecourt} returns of forecourts or of days with no bay sale left out`,
  });
}
