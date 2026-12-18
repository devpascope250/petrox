/**
 * Pump tests (old site_transfers, type test_pump) → PumpTest.
 *
 * Old row: the site (from_site_id = to_site_id), the nozzle, the litres (qty)
 * at the nozzle's price (unit_price, amount), the day it was done (done_at),
 * who entered it (done_by) and the photo (supporting_doc, kept on the old
 * server under /uploads/transfers and linked there).
 * status 2 = approved, 3 = rejected (both decided by approved_by, Strategic
 * Management; the reason was appended to the comment as "[REJECTED: …]"), 1 = sent and waiting, 0 = a draft never sent: not carried.
 * The test is tied to that day's pump index reading of the nozzle when one
 * reading can hold it (its shift and attendant come with it); else it stands
 * on the nozzle and day alone. The one old fuel "transfer" between sites is not a test.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { nextDocumentNumber } from "../../../src/shared/numbering/document-number.js";
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

type Old = {
  id: number; site: number; nozzle: number | null; qty: unknown; price: unknown; amount: unknown; doc: string | null; comments: string | null;
  status: number; doneBy: number | null; doneAt: Date | null; approvedBy: number | null; approvedAt: Date | null; createdAt: Date; updatedAt: Date | null;
};

export const PUMP_TEST_STATUS: Record<number, "pending" | "approved" | "rejected" | undefined> = { 1: "pending", 2: "approved", 3: "rejected" };
export const LEGACY_TEST_DOCS_URL = (process.env.LEGACY_TEST_DOCS_URL ?? "https://mis.ikwim.com/uploads/transfers").replace(/\/+$/, "");
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
/** The old page appended "[REJECTED: reason]" to the comment: the reason, and the comment without it. */
export function splitRejection(comments: string | null) {
  const m = /\[REJECTED:\s*([^\]]*)\]/i.exec(comments ?? "");
  return { reason: m?.[1]?.trim() || null, comment: (comments ?? "").replace(/\[REJECTED:[^\]]*\]/gi, "").trim() || null };
}

export async function migratePumpTests(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const rows = await readOld<Old>(tx, `
    SELECT id, from_site_id site, nozzle_id nozzle, qty, unit_price price, amount, supporting_doc doc, comments, status,
      done_by doneBy, done_at doneAt, approved_by approvedBy, approved_at approvedAt, created_at createdAt, updated_at updatedAt
    FROM {old}.site_transfers WHERE type = 'test_pump' ORDER BY id`);
  for (const r of rows) {
    if (await ids.has("site_transfers", r.id)) { report.existing(); continue; }
    const status = PUMP_TEST_STATUS[Number(r.status)];
    if (!status) { report.skip("site_transfers", r.id, "a draft never sent"); continue; }
    const litres = Math.round(num(r.qty) * 100) / 100;
    if (!(litres > 0)) { report.skip("site_transfers", r.id, `no litres (${String(r.qty)})`); continue; }
    const siteId = await ids.get("tbl_sites", r.site);
    const nozzleId = await ids.get("tbl_nozzle", r.nozzle);
    const nozzle = nozzleId ? await tx.tblNozzle.findUnique({ where: { id: nozzleId }, select: { id: true, pumpId: true, cuve: { select: { itemId: true } } } }) : null;
    if (!siteId || siteId === "central" || !nozzle) { report.skip("site_transfers", r.id, `site ${r.site} or nozzle ${r.nozzle} was not carried over`); continue; }
    const dateOn = new Date(`${(r.doneAt ?? r.createdAt).toISOString().slice(0, 10)}T00:00:00Z`);
    // The reading of that nozzle and day that can hold the litres; the one that counted most when several can.
    const readings = await tx.pumpIndex.findMany({
      where: { nozzleId: nozzle.id, dateOn }, select: { id: true, shiftSiteId: true, attendantId: true, startIndex: true, endIndex: true },
    });
    const reading = readings
      .map((x) => ({ ...x, counted: Number(x.endIndex) - Number(x.startIndex) }))
      .filter((x) => x.counted + 0.001 >= litres)
      .sort((a, b) => b.counted - a.counted)[0];
    const price = new Prisma.Decimal(num(r.price)).toDecimalPlaces(2);
    const amount = num(r.amount) > 0 ? new Prisma.Decimal(num(r.amount)).toDecimalPlaces(2) : price.mul(litres).toDecimalPlaces(2);
    const createdBy = (r.doneBy ? await ids.get("tbl_users", r.doneBy) : undefined) ?? actor.id;
    const decided = status !== "pending";
    const { reason, comment } = splitRejection(r.comments);
    const decidedBy = decided ? ((r.approvedBy ? await ids.get("tbl_users", r.approvedBy) : undefined) ?? actor.id) : null;
    const id = randomUUID();
    const testNo = await nextDocumentNumber(tx, { name: "pump-test", period: dateOn.toISOString().slice(0, 4), prefix: "PT" });
    await tx.pumpTest.create({
      data: {
        id, testNo, siteId, pumpIndexId: reading?.id ?? null, pumpId: nozzle.pumpId, nozzleId: nozzle.id, itemId: nozzle.cuve.itemId,
        shiftSiteId: reading?.shiftSiteId ?? null, attendantId: reading?.attendantId ?? null, dateOn,
        litres: new Prisma.Decimal(litres), unitPrice: price, amount,
        documentUrl: r.doc?.trim() ? `${LEGACY_TEST_DOCS_URL}/${encodeURIComponent(r.doc.trim())}` : null,
        note: [comment, "From the old system"].filter(Boolean).join(" — "),
        status, createdBy, createdAt: r.createdAt,
        ...(decided ? { decidedBy, decidedAt: r.approvedAt ?? r.updatedAt ?? r.createdAt, decisionNote: status === "rejected" ? (reason ?? "Rejected in the old system") : null } : {}),
      },
    });
    await ids.set("site_transfers", r.id, "PumpTest", id, "created");
    report.created();
    if (!reading) report.skips.push({ table: "site_transfers", oldId: String(r.id), reason: `NOTE ${testNo}: no reading of that nozzle on ${dateOn.toISOString().slice(0, 10)} holds ${litres} L — kept on the nozzle and day` });
  }
}
