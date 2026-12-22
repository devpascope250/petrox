/**
 * invoice-bay-links: old invoice lines that billed a bay sale or a service
 * (tbl_invoice types 2 and 3, and the odd type 1 that was a bay sale) were
 * carried over before the bay sales were, as "Old sale N (not carried over)"
 * or "Service (old system)". This links each to the LubBay sale it became —
 * N is the old tbl_transaction row, its receipt (site, trans_code) is the sale
 * `Old system <trans_code>`; a service is `SRV-<pserve_id>` — and marks the
 * sale as billed by that invoice, so Bay Credits no longer counts it as owed
 * once the invoice is paid. The line keeps the old figures. A line on a
 * rejected invoice, or taken off one, only names its sale (the trail).
 *
 * Runs after phase 9 (bay services); again on a top-up; or alone on a
 * database already built: `pnpm legacy:migrate invoice-bay-links --apply`.
 */
import { readOld, type IdMap, type Report, type Tx } from "../context.js";

const OLD_SALE = /^Old sale (\d+) \(not carried over\)$/;

export async function linkInvoiceBaySales(tx: Tx, ids: IdMap, report: Report) {
  const lines = await tx.clientInvoiceLine.findMany({
    where: { baySaleId: null, transactionId: null, OR: [{ product: { startsWith: "Old sale " } }, { oldServiceId: { not: null } }] },
    select: { id: true, kind: true, product: true, oldServiceId: true, rejected: true, invoice: { select: { id: true, invoiceNo: true, status: true, issuedOn: true } } },
  });
  if (!lines.length) return console.log("  invoice-bay-links: nothing left to link");

  // Old sale rows → their receipt → the bay sale.
  const oldIds = [...new Set(lines.map((l) => OLD_SALE.exec(l.product)?.[1]).filter((v): v is string => Boolean(v)))];
  const receipt = new Map<string, { site: number; code: string }>();
  for (let i = 0; i < oldIds.length; i += 2000) {
    const part = oldIds.slice(i, i + 2000).map(Number).filter(Number.isFinite);
    if (!part.length) continue;
    for (const r of await readOld<{ id: number; s: number; code: string | null }>(tx, `SELECT trans_id id, site_id s, trans_code code FROM {old}.tbl_transaction WHERE trans_id IN (${part.join(",")})`)) {
      if (r.code) receipt.set(String(r.id), { site: Number(r.s), code: r.code });
    }
  }
  const sites = await ids.all("tbl_sites");
  const notes = [...new Set([...receipt.values()].map((r) => `Old system ${r.code}`))];
  const bySiteNote = new Map<string, string>();
  for (let i = 0; i < notes.length; i += 2000) {
    for (const s of await tx.lubBaySale.findMany({ where: { note: { in: notes.slice(i, i + 2000) } }, select: { id: true, siteId: true, note: true } })) {
      bySiteNote.set(`${s.siteId}|${s.note}`, s.id);
    }
  }
  const services = await ids.all("tbl_provided_services");

  const saleOf = (l: (typeof lines)[number]) => {
    if (l.oldServiceId !== null) return services.get(String(l.oldServiceId))?.newId;
    const old = OLD_SALE.exec(l.product)?.[1];
    const r = old ? receipt.get(old) : undefined;
    const siteId = r ? sites.get(String(r.site))?.newId : undefined;
    return r && siteId ? bySiteNote.get(`${siteId}|Old system ${r.code}`) : undefined;
  };

  const tally = { bay: 0, services: 0, fuel: 0, billed: 0, twice: 0 };
  const billedBy = new Map<string, { invoiceId: string; invoiceNo: string; approved: boolean; issuedOn: Date }>();
  for (const l of lines) {
    const saleId = saleOf(l);
    if (!saleId) {
      // Not a bay sale: a fuel sale the old system dropped (still kept as the old figures).
      if (l.oldServiceId === null) tally.fuel++;
      else report.skip("tbl_provided_services", l.oldServiceId, `invoice ${l.invoice.invoiceNo}: the service was not carried over`);
      continue;
    }
    await tx.clientInvoiceLine.update({ where: { id: l.id }, data: { baySaleId: saleId, ...(l.kind === "credit" ? { kind: "bay" } : {}) } });
    if (l.oldServiceId !== null) tally.services++; else tally.bay++;
    if (l.rejected || (l.invoice.status !== "approved" && l.invoice.status !== "pending")) continue;
    // One receipt billed on two live invoices: the approved one, else the later, keeps it.
    const now = { invoiceId: l.invoice.id, invoiceNo: l.invoice.invoiceNo, approved: l.invoice.status === "approved", issuedOn: l.invoice.issuedOn };
    const was = billedBy.get(saleId);
    if (was && was.invoiceId !== now.invoiceId) {
      tally.twice++;
      report.skips.push({ table: "tbl_invoice", oldId: now.invoiceNo, reason: `NOTE a bay sale is on ${was.invoiceNo} and ${now.invoiceNo}: kept on the ${was.approved && !now.approved ? "first" : "second"}` });
      if (was.approved && !now.approved) continue;
      if (was.approved === now.approved && was.issuedOn > now.issuedOn) continue;
    }
    billedBy.set(saleId, now);
  }
  for (const [saleId, b] of billedBy) {
    const done = await tx.lubBaySale.updateMany({ where: { id: saleId, OR: [{ invoiceId: null }, { invoiceId: b.invoiceId }] }, data: { invoiceId: b.invoiceId } });
    tally.billed += done.count;
  }
  console.log(`  invoice-bay-links: ${tally.bay} bay lines and ${tally.services} service lines linked; ${tally.billed} sales marked billed; `
    + `${tally.fuel} old fuel lines left as they were${tally.twice ? `; ${tally.twice} sales on two invoices` : ""}`);
}
