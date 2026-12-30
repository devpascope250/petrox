/**
 * Phase 3 — the old shop / LubBay stock history, replayed from HISTORY_FROM
 * (2025-01-01) into the new documents, so the new system's stock, reports and
 * valuations read as if it had been used all along.
 *
 * The old system's stock is a ledger: tbl_po_transaction puts stock in,
 * tbl_transaction takes it out, and for 674 of 684 product/places their sum is
 * exactly tbl_item_stock. Each old row becomes what the new app writes for it,
 * dated when it happened:
 *
 *   before HISTORY_FROM, summed       → opening receipt (OS) at central + a received transfer per site
 *   in at central (a PO / RO / RE)    → a supplier receipt (P.O), delivered
 *   in at a site, straight from a
 *     supplier (no transfer behind it) → a receipt at central and a transfer to the site the same day
 *   TO document, central → site        → a transfer: out when sent, in when received (short if less came)
 *   TO document still waiting          → a pending transfer, for someone to approve and receive
 *   TO document, site → central / site → a stock count (SE) out at the site and in where it went:
 *                                        the new system only sends from central
 *   sale at a site (trans_code)        → a bay sale, approved, paid per account; CREDIT is left unpaid
 *                                        on the client (Bay Credits)
 *   out with no document, sale at central, in with no document → a stock count, with the reason
 *
 * Quantities (the user's rule of 2026-12-10): stock stays on the pack it came
 * in, counted in the item's base measure — old lubricant quantities are litres
 * and go across as they are (52 L of the old 1×4L QUARTZ 5000 is 52 on 3X4L).
 * Nothing is split into whole packs and loose litres, nothing is ever put on
 * the base unit, and no pack is opened: an old pack has its own ledger, so its
 * sales take from it alone, never from a sister carton.
 *
 * Documents are AS RECORDED (the user's rule of 2026-12-23, migration
 * 20261223150000_lubbay_recorded_as_typed): every line holds the litres /
 * pieces / kg themselves with factor 1, and every price is per that measure —
 * the old system's own per-litre figures. The pack is only a label; nothing
 * here multiplies or divides a document line by its size.
 *
 * When stock is not there for an old out (the old system allowed it), a count
 * adjustment "found" puts it there first — listed. At the end every pack, at
 * every place, is lined up with tbl_item_stock by one last count.
 * One-shot: the marker `lubbay_history/done` says it ran.
 *
 * Top-up (`lubbay-topup`): the same replay over the old rows written since
 * (ids past the watermark: tbl_transaction, tbl_po_transaction, tbl_reg_po),
 * starting from the stock the database holds now, and lined up again with
 * tbl_item_stock at the end. A TO sent before the watermark and received
 * after it shows as stock received without a document; the line-up settles it.
 */
import { randomUUID } from "node:crypto";
import { HISTORY_FROM, lastOldId, migrationActor, oldPerPack, readOld, setWatermark, watermark, type IdMap, type Report, type Tx } from "../context.js";
import { CREDIT } from "./accounts.js";
import { CENTRAL } from "./sites.js";

// ── Old rows ──────────────────────────────────────────────────────────────
type InRow = { id: number; a: number; s: number; ord: number | null; q: number; d: string; user: number | null; no: string | null; supp: number | null; priceId: number | null };
type OutRow = { id: number; a: number; s: number; q: number; price: number; amount: number; disc: number; code: string | null; pay: number | null; client: number | null; user: number | null; d: string; plate: string | null };
type ToRow = { id: number; no: string; a: number; q: number; recv: number | null; d: string; rd: string | null; from: number; to: number; status: number; user: number | null };

/** Quantities are kept in hundredths (Decimal(18,2) in the database): integers, no float drift. */
const cq = (n: number) => Math.round(n * 100);
const dq = (c: number) => (c / 100).toFixed(2);
const day = (d: string | Date) => (typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const at = (d: string, hour: number, seq: number) => new Date(Date.parse(`${day(d)}T00:00:00Z`) + hour * 3600_000 + seq * 1000);
const perPack = oldPerPack;

type Unit = { id: string; itemId: string; fac: number };
type Pack = { unit: Unit; small: Unit; oldPerPack: number; isService: boolean };
type Place = string; // CENTRAL or a site id
type Batch = { id: string; itemId: string; unitId: string; cost: number | null; reference: string; origin: "receipt" | "packOpen" | "count"; parentBatchId: string | null; receivedC: number; centralC: number; createdAt: Date; receiptLineId: string | null };
type Move = { id: string; level: "central" | "site"; siteId: string | null; itemId: string; batchId: string; kind: string; quantity: string; receiptId?: string; transferId?: string; countId?: string; saleId?: string; createdBy: string; createdAt: Date };

type After = { tx: number; po: number; reg: number };
const STEP = "lubbay";

async function lastIds(tx: Tx): Promise<After> {
  return {
    tx: await lastOldId(tx, "tbl_transaction", "trans_id"),
    po: await lastOldId(tx, "tbl_po_transaction", "trans_id"),
    reg: await lastOldId(tx, "tbl_reg_po", "order_id"),
  };
}
async function saveWatermarks(ids: IdMap, w: After) {
  await setWatermark(ids, STEP, "tbl_transaction", w.tx);
  await setWatermark(ids, STEP, "tbl_po_transaction", w.po);
  await setWatermark(ids, STEP, "tbl_reg_po", w.reg);
}

export async function migrateLubBayHistory(tx: Tx, ids: IdMap, report: Report) {
  if (await ids.has("lubbay_history", "done")) { report.existing(); return; }
  const last = await lastIds(tx);
  await replay(tx, ids, report, null);
  await ids.set("lubbay_history", "done", "LubBayStockMove", "*", "created");
  await saveWatermarks(ids, last);
}

export async function migrateLubBayTopup(tx: Tx, ids: IdMap, report: Report) {
  if (!(await ids.has("lubbay_history", "done"))) throw new Error("run lubbay-history first");
  const after: After = {
    tx: await watermark(ids, STEP, "tbl_transaction"), po: await watermark(ids, STEP, "tbl_po_transaction"), reg: await watermark(ids, STEP, "tbl_reg_po"),
  };
  const last = await lastIds(tx);
  await replay(tx, ids, report, after);
  await saveWatermarks(ids, { tx: Math.max(after.tx, last.tx), po: Math.max(after.po, last.po), reg: Math.max(after.reg, last.reg) });
}

async function replay(tx: Tx, ids: IdMap, report: Report, after: After | null) {
  const actor = await migrationActor(tx);
  const FROM = HISTORY_FROM;
  const opening = new Date(Date.parse(`${FROM}T00:00:00Z`) - 12 * 3600_000); // the evening before the history starts

  // ── What the earlier phases mapped ──
  const packMap = await ids.all("tbl_item_assign");
  const siteOf = async (old: number) => ids.get("tbl_sites", old);
  const userMap = await ids.all("tbl_users");
  const clientMap = await ids.all("tbl_clients");
  const accountMap = await ids.all("tbl_accounts");
  const supplierMap = await ids.all("tbl_supplier");
  const user = (old: number | null) => (old && userMap.get(String(old))?.newId) || actor.id;

  // Units of every migrated item, and each item's smallest unit (what is sold loose).
  const unitIds = [...new Set([...packMap.values()].map((p) => p.newId))];
  const touched = await tx.itemUnit.findMany({ where: { id: { in: unitIds } }, select: { itemId: true } });
  const allUnits = await tx.itemUnit.findMany({
    where: { itemId: { in: [...new Set(touched.map((u) => u.itemId))] } },
    select: { id: true, itemId: true, factorialValue: true, item: { select: { isService: true } } },
  });
  const unitById = new Map(allUnits.map((u) => [u.id, { id: u.id, itemId: u.itemId, fac: u.factorialValue }]));
  const unitsOf = new Map<string, Unit[]>();
  for (const u of unitById.values()) unitsOf.set(u.itemId, [...(unitsOf.get(u.itemId) ?? []), u].sort((a, b) => a.fac - b.fac));
  const service = new Set(allUnits.filter((u) => u.item.isService).map((u) => u.itemId));

  // Shop products only: fuel (class 1) is the tanks' business.
  const shop = new Set((await readOld<{ a: number }>(tx, `
    SELECT a.assign_id a FROM {old}.tbl_item_assign a JOIN {old}.tbl_ucateg u ON u.ucateg_id = a.catg_id
    JOIN {old}.tbl_categories c ON c.catg_id = u.categ_id JOIN {old}.tbl_items i ON i.item_id = c.itm_id WHERE i.class_item <> 1`)).map((r) => r.a));
  const packs = new Map<number, Pack>();
  for (const a of shop) {
    const p = packMap.get(String(a));
    const unit = p && unitById.get(p.newId);
    if (!p || !unit) continue;
    packs.set(a, { unit, small: unitsOf.get(unit.itemId)![0], oldPerPack: perPack(p.factor ?? 1), isService: service.has(unit.itemId) });
  }

  // ── Old rows ──
  const ins = (await readOld<InRow>(tx, `
    SELECT p.trans_id id, CAST(p.item_assgn_id AS UNSIGNED) a, p.site_id s, p.ord_id ord, p.qty q, p.trans_date d, p.user, r.order_no no, r.poSupp supp, r.price_id priceId
    FROM {old}.tbl_po_transaction p LEFT JOIN {old}.tbl_reg_po r ON r.order_id = p.ord_id
    WHERE p.status = 1 AND p.trans_date IS NOT NULL ${after ? `AND p.trans_id > ${after.po}` : ""} ORDER BY p.trans_date, p.trans_id`)).filter((r) => shop.has(Number(r.a)));
  const outs = (await readOld<OutRow>(tx, `
    SELECT t.trans_id id, t.assign_id a, t.site_id s, t.quantity q, t.price, t.amount, COALESCE(t.discount_amt, 0) disc, t.trans_code code,
      t.pay_mode pay, t.client_id client, COALESCE(t.user_id, t.done_by) user, COALESCE(t.trans_date, DATE(t.createdAt)) d, t.plate_no plate
    FROM {old}.tbl_transaction t WHERE t.status = 1 AND COALESCE(t.trans_date, DATE(t.createdAt)) IS NOT NULL ${after ? `AND t.trans_id > ${after.tx}` : ""}
    ORDER BY d, t.trans_id`)).filter((r) => shop.has(Number(r.a)));
  const tos = (await readOld<ToRow>(tx, `
    SELECT order_id id, order_no no, iAssign_Id a, qty_order q, qty_receive recv, orderDate d, DATE(rec_date) rd, site_id \`from\`, oSte \`to\`, order_status status, puser_ID user
    FROM {old}.tbl_reg_po WHERE type = 2 AND orderDate >= '${FROM}' ${after ? `AND order_id > ${after.reg}` : ""} ORDER BY orderDate, order_id`)).filter((r) => shop.has(Number(r.a)));
  const orderPrice = new Map((await readOld<{ id: number; price: number }>(tx, "SELECT price_id id, order_price price FROM {old}.tbl_item_price")).map((r) => [r.id, Number(r.price)]));
  const lastPrice = new Map((await readOld<{ a: number; price: number }>(tx, `
    SELECT p.assign_id a, p.order_price price FROM {old}.tbl_item_price p
    JOIN (SELECT assign_id, MAX(price_id) id FROM {old}.tbl_item_price WHERE order_price > 0 GROUP BY assign_id) l ON l.id = p.price_id`)).map((r) => [Number(r.a), Number(r.price)]));
  // Site and pack pairs that sold at their own price: a retail site price that differs from the shared
  // one on Order Pricing (old tbl_item_price.price). Every other sale was at the shared price.
  const ownPrice = new Set((await readOld<{ s: number; a: number }>(tx, `
    SELECT s.iSite_id s, s.asgn_id a FROM {old}.tbl_iSte_price s
    JOIN (SELECT iSite_id, asgn_id, MAX(sprice_id) id FROM {old}.tbl_iSte_price WHERE p_sts = 1 AND type_id = 2 AND s_price > 0 GROUP BY iSite_id, asgn_id) l ON l.id = s.sprice_id
    LEFT JOIN (SELECT p.assign_id, p.price FROM {old}.tbl_item_price p
      JOIN (SELECT assign_id, MAX(price_id) id FROM {old}.tbl_item_price WHERE p_status = 1 GROUP BY assign_id) m ON m.id = p.price_id) ip ON ip.assign_id = s.asgn_id
    WHERE ip.price IS NULL OR ABS(s.s_price - ip.price) >= 0.01`)).map((r) => `${r.s}|${r.a}`));
  const balances = (await readOld<{ a: number; s: number; q: number }>(tx,
    "SELECT iassign_id a, isite_id s, SUM(iquantity) q FROM {old}.tbl_item_stock GROUP BY iassign_id, isite_id")).filter((r) => shop.has(Number(r.a)));

  // MySQL hands some of these back as text (site_id in tbl_po_transaction is a varchar): numbers, or `=== 1` never holds.
  const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
  for (const r of [...ins, ...outs, ...tos]) { r.id = Number(r.id); r.a = Number(r.a); r.q = Number(r.q); r.d = day(r.d); }
  for (const r of ins) { r.s = Number(r.s); r.ord = num(r.ord); r.user = num(r.user); r.supp = num(r.supp); r.priceId = num(r.priceId); }
  for (const r of outs) { r.s = Number(r.s); r.pay = num(r.pay); r.client = num(r.client); r.user = num(r.user); }
  for (const r of tos) { r.from = Number(r.from); r.to = Number(r.to); r.status = Number(r.status); r.user = num(r.user); r.recv = num(r.recv); r.rd = r.rd ? day(r.rd) : null; }
  for (const b of balances) { b.a = Number(b.a); b.s = Number(b.s); }
  const missing = new Set([...ins, ...outs].filter((r) => !packs.has(r.a)).map((r) => r.a));
  for (const a of missing) report.skip("tbl_item_assign", a, "moved in the old system but its pack was not carried over (items.csv)");

  // ── The new stock, kept in memory ──
  const batches = new Map<string, Batch>();
  const central = new Map<string, string[]>(); // unit → batch ids, oldest first
  const sites = new Map<string, Map<string, Map<string, number>>>(); // site → unit → batch → hundredths
  const moves: Move[] = [];
  const out = {
    receipts: [] as Record<string, unknown>[], receiptLines: [] as Record<string, unknown>[],
    transfers: [] as Record<string, unknown>[], transferLines: [] as Record<string, unknown>[], transferPicks: [] as Record<string, unknown>[],
    sales: [] as Record<string, unknown>[], saleLines: [] as Record<string, unknown>[], salePicks: [] as Record<string, unknown>[], salePayments: [] as Record<string, unknown>[],
    counts: [] as Record<string, unknown>[], countLines: [] as Record<string, unknown>[],
  };
  const tally = { found: 0, foundLines: [] as string[], shortTransfers: 0, creditNoClient: 0, noAccount: 0 };
  const lastCost = new Map<string, number | null>();

  // A top-up starts from the stock the database holds now: its batches at central and on the sites.
  const start = { central: new Map<string, number>(), site: new Map<string, number>() }; // batch → hundredths; site|batch → hundredths
  if (after) {
    const known = await tx.lubBayBatch.findMany({
      where: { itemUnitId: { in: [...unitById.keys()] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, itemId: true, itemUnitId: true, unitCost: true, reference: true, origin: true, parentBatchId: true, received: true, onHand: true, createdAt: true, receiptLineId: true },
    });
    for (const k of known) {
      const b: Batch = {
        id: k.id, itemId: k.itemId, unitId: k.itemUnitId, cost: k.unitCost === null ? null : Number(k.unitCost), reference: k.reference,
        origin: k.origin as Batch["origin"], parentBatchId: k.parentBatchId, receivedC: cq(Number(k.received)), centralC: cq(Number(k.onHand)),
        createdAt: k.createdAt, receiptLineId: k.receiptLineId,
      };
      batches.set(b.id, b);
      start.central.set(b.id, b.centralC);
      if (b.centralC > 0) central.set(b.unitId, [...(central.get(b.unitId) ?? []), b.id]);
      if (b.cost !== null) lastCost.set(b.unitId, b.cost);
    }
    const held0 = await tx.lubBaySiteStock.findMany({ where: { batchId: { in: [...batches.keys()] } }, select: { siteId: true, batchId: true, quantity: true } });
    for (const h of held0) {
      const c = cq(Number(h.quantity));
      start.site.set(`${h.siteId}|${h.batchId}`, c);
      const b = batches.get(h.batchId)!;
      let byUnit = sites.get(h.siteId);
      if (!byUnit) sites.set(h.siteId, (byUnit = new Map()));
      let m = byUnit.get(b.unitId);
      if (!m) byUnit.set(b.unitId, (m = new Map()));
      m.set(h.batchId, c);
    }
  }

  // Document numbers carry on from what the new database already has, year by year.
  const seq = new Map((await tx.numberSequence.findMany({ select: { name: true, period: true, value: true } })).map((r) => [`${r.name}|${r.period}`, r.value]));
  const number = (name: string, prefix: string, when: Date) => {
    const period = String(when.getUTCFullYear());
    const value = (seq.get(`${name}|${period}`) ?? 0) + 1;
    seq.set(`${name}|${period}`, value);
    return `${prefix}-${period}-${String(value).padStart(4, "0")}`;
  };

  const held = (place: Place, unitId: string) => place === CENTRAL
    ? (central.get(unitId) ?? []).reduce((s, b) => s + batches.get(b)!.centralC, 0)
    : [...(sites.get(place)?.get(unitId)?.values() ?? [])].reduce((s, c) => s + c, 0);
  const siteMap = (siteId: string, unitId: string) => {
    let byUnit = sites.get(siteId);
    if (!byUnit) sites.set(siteId, (byUnit = new Map()));
    let m = byUnit.get(unitId);
    if (!m) byUnit.set(unitId, (m = new Map()));
    return m;
  };
  const put = (place: Place, batch: Batch, c: number) => {
    if (place === CENTRAL) {
      batch.centralC += c;
      const list = central.get(batch.unitId) ?? [];
      if (!list.includes(batch.id)) central.set(batch.unitId, [...list, batch.id]);
    } else {
      const m = siteMap(place, batch.unitId);
      m.set(batch.id, (m.get(batch.id) ?? 0) + c);
    }
  };
  const move = (place: Place, batch: Batch, kind: string, c: number, doc: Partial<Move>, by: string, when: Date) => moves.push({
    id: randomUUID(), level: place === CENTRAL ? "central" : "site", siteId: place === CENTRAL ? null : place, itemId: batch.itemId,
    batchId: batch.id, kind, quantity: dq(c), createdBy: by, createdAt: when, ...doc,
  });
  const newBatch = (unitId: string, fields: Partial<Batch>, when: Date): Batch => {
    const unit = unitById.get(unitId)!;
    const b: Batch = { id: randomUUID(), itemId: unit.itemId, unitId, cost: null, reference: "", origin: "receipt", parentBatchId: null, receivedC: 0, centralC: 0, createdAt: when, receiptLineId: null, ...fields };
    batches.set(b.id, b);
    if (b.cost !== null) lastCost.set(unitId, b.cost);
    return b;
  };

  /** Takes up to `c` of one unit off a place, oldest first; returns the picks. */
  const takeOwn = (place: Place, unitId: string, c: number) => {
    const picks: Array<{ batch: Batch; c: number }> = [];
    let left = c;
    const sources: Array<[string, number]> = place === CENTRAL
      ? (central.get(unitId) ?? []).map((id) => [id, batches.get(id)!.centralC])
      : [...(sites.get(place)?.get(unitId)?.entries() ?? [])];
    for (const [batchId, have] of sources) {
      if (left <= 0) break;
      const take = Math.min(have, left);
      if (take <= 0) continue;
      const batch = batches.get(batchId)!;
      if (place === CENTRAL) batch.centralC -= take; else sites.get(place)!.get(unitId)!.set(batchId, have - take);
      picks.push({ batch, c: take });
      left -= take;
    }
    return { picks, left };
  };

  // Stock counts (SE) written by the replay: one per place, day and reason; a line per unit.
  const countDocs = new Map<string, { id: string; no: string; lines: Map<string, { theory: number; physical: number }> }>();
  const adjust = (place: Place, unitId: string, c: number, when: Date, reason: string, by: string) => {
    if (!c) return [] as Array<{ batch: Batch; c: number }>;
    const key = `${place}|${day(when.toISOString())}|${reason}`;
    let doc = countDocs.get(key);
    if (!doc) {
      doc = { id: randomUUID(), no: number("lubbay-count", "SE", when), lines: new Map() };
      countDocs.set(key, doc);
      out.counts.push({
        id: doc.id, countNo: doc.no, level: place === CENTRAL ? "central" : "site", siteId: place === CENTRAL ? null : place,
        countDate: new Date(`${day(when.toISOString())}T00:00:00Z`), note: `Old system: ${reason}`, status: "approved",
        createdBy: by, approvedBy: by, approvedAt: when, createdAt: when,
      });
    }
    const line = doc.lines.get(unitId) ?? { theory: held(place, unitId), physical: held(place, unitId) };
    line.physical += c;
    doc.lines.set(unitId, line);
    const ref = { countId: doc.id };
    if (c > 0) {
      const b = newBatch(unitId, { origin: "count", reference: doc.no, cost: lastCost.get(unitId) ?? null }, when);
      put(place, b, c);
      move(place, b, "countAdjust", c, ref, by, when);
      return [{ batch: b, c }];
    }
    const { picks, left } = takeOwn(place, unitId, -c);
    for (const p of picks) move(place, p.batch, "countAdjust", -p.c, ref, by, when);
    if (left > 0) report.skips.push({ table: "lubbay_history", oldId: unitId, reason: `could not take ${dq(left)} more off for "${reason}"` });
    return picks;
  };

  /** Takes `c` of a pack off a place for an old out: its own stock only; if the old system still sold more than was there, "found" first. */
  const take = (place: Place, unitId: string, c: number, by: string, when: Date) => {
    const short = c - held(place, unitId);
    if (short > 0) {
      adjust(place, unitId, short, when, "stock found: the old system took out more than it held", by);
      tally.found++;
      if (tally.foundLines.length < 200) tally.foundLines.push(`${day(when.toISOString())} ${place === CENTRAL ? "central" : place} unit ${unitId}: ${dq(short)}`);
    }
    return takeOwn(place, unitId, c).picks;
  };

  /** An old quantity of an old pack, as it is, on its new pack in the base measure: q old units × (base per pack ÷ old units per pack). */
  const baseOf = (a: number, q: number) => { const p = packs.get(a)!; return cq(q * p.unit.fac / p.oldPerPack); };
  const split = (a: number, q: number) => [{ unit: packs.get(a)!.unit, c: baseOf(a, q) }].filter((x) => x.c);
  /**
   * Old price per old quantity → per unit of the base measure (the U.P a document shows, as
   * recorded). The same figure as the old one whenever the new pack holds what the old one did.
   */
  const basePrice = (a: number, oldPrice: number | null) => {
    if (oldPrice === null || !(oldPrice > 0)) return null;
    const p = packs.get(a)!;
    return Math.round((oldPrice * p.oldPerPack / p.unit.fac) * 10000) / 10000;
  };

  /** A supplier receipt at central (P.O delivered), or the opening one. Returns the batch per unit. */
  const receive = (lines: Array<{ a: number; q: number; price: number | null }>, when: Date, by: string, opts: { opening?: boolean; reference: string; supplier?: string | null; note?: string }) => {
    const receiptId = randomUUID();
    const receiptNo = opts.opening ? number("lubbay-opening", "OS", when) : number("lubbay-po", "PO", when);
    out.receipts.push({
      id: receiptId, receiptNo, type: opts.opening ? "opening" : "supplier", supplierId: opts.supplier ?? null, reference: opts.reference,
      receivedDate: new Date(`${day(when.toISOString())}T00:00:00Z`), note: opts.note ?? null, status: "delivered",
      createdBy: by, approvedBy: by, approvedAt: when, deliveredBy: by, deliveredAt: when, createdAt: when,
    });
    const made: Array<{ batch: Batch; c: number }> = [];
    for (const l of lines) for (const part of split(l.a, l.q)) {
      const cost = basePrice(l.a, l.price);
      const lineId = randomUUID();
      out.receiptLines.push({
        id: lineId, receiptId, itemId: part.unit.itemId, itemUnitId: part.unit.id, quantity: dq(part.c), factor: 1,
        baseQuantity: dq(part.c), unitPrice: cost === null ? null : cost.toFixed(2), unitCost: cost === null ? null : cost.toFixed(4),
      });
      // The batch is valued per base unit, as the app values it.
      const b = newBatch(part.unit.id, { reference: receiptNo, cost, receivedC: part.c, receiptLineId: lineId }, when);
      put(CENTRAL, b, part.c);
      move(CENTRAL, b, "receipt", part.c, { receiptId }, by, when);
      made.push({ batch: b, c: part.c });
    }
    return made;
  };

  /**
   * A transfer from central: sent at `sentAt` (picks), received at `receivedAt` with `got` of each old line (null = all).
   * Returns the receiving, for the caller to run when the site took it in — the site never holds, at any
   * moment, what by date has not arrived yet.
   */
  const transfer = (siteId: string, lines: Array<{ a: number; q: number; got: number | null }>, sentAt: Date, receivedAt: Date | null, by: string, note: string, status: "received" | "pending" = "received") => {
    const arrivals: Array<() => void> = [];
    const transferId = randomUUID();
    const transferNo = number("lubbay-transfer", "TO", sentAt);
    out.transfers.push({
      id: transferId, transferNo, siteId, note, status, createdBy: by, createdAt: sentAt,
      approvedBy: status === "pending" ? null : by, approvedAt: status === "pending" ? null : sentAt,
      receivedBy: status === "received" ? by : null, receivedAt: status === "received" ? (receivedAt ?? sentAt) : null,
    });
    // One line per unit: old lines on the same unit add up.
    const perUnit = new Map<string, { unit: Unit; c: number; gotC: number }>();
    for (const l of lines) {
      const sent = split(l.a, l.q);
      const got = l.got === null ? sent : split(l.a, l.got);
      for (const part of sent) {
        const e = perUnit.get(part.unit.id) ?? { unit: part.unit, c: 0, gotC: 0 };
        e.c += part.c;
        perUnit.set(part.unit.id, e);
      }
      for (const part of got) perUnit.get(part.unit.id) && (perUnit.get(part.unit.id)!.gotC += part.c);
    }
    for (const { unit, c, gotC } of perUnit.values()) {
      const lineId = randomUUID();
      out.transferLines.push({
        id: lineId, transferId, itemId: unit.itemId, itemUnitId: unit.id, quantity: dq(c), factor: 1, baseQuantity: dq(c),
        receivedQuantity: status === "received" ? dq(Math.min(gotC, c)) : null,
      });
      if (status === "pending") continue;
      const picks = take(CENTRAL, unit.id, c, by, sentAt);
      let toGive = Math.min(gotC, c);
      for (const p of picks) {
        move(CENTRAL, p.batch, "transferOut", -p.c, { transferId }, by, sentAt);
        const got = Math.min(p.c, toGive);
        toGive -= got;
        out.transferPicks.push({ id: randomUUID(), lineId, batchId: p.batch.id, quantity: dq(p.c), received: dq(got) });
        const when = receivedAt ?? sentAt;
        arrivals.push(() => {
          if (got > 0) { put(siteId, p.batch, got); move(siteId, p.batch, "transferIn", got, { transferId }, by, when); }
          if (p.c - got > 0) { move(siteId, p.batch, "transferShort", -(p.c - got), { transferId }, by, when); tally.shortTransfers++; }
        });
      }
    }
    return () => arrivals.forEach((arrive) => arrive());
  };

  // ── 1. Opening: everything before the history start, summed per pack and place ──
  const before = new Map<string, number>();
  for (const r of ins) if (r.d < FROM && packs.has(r.a)) before.set(`${r.a}|${r.s}`, (before.get(`${r.a}|${r.s}`) ?? 0) + Number(r.q));
  for (const r of outs) if (r.d < FROM && packs.has(r.a)) before.set(`${r.a}|${r.s}`, (before.get(`${r.a}|${r.s}`) ?? 0) - Number(r.q));
  const openAt = new Map<number, Array<{ a: number; q: number }>>();
  for (const [key, q] of before) {
    const [a, s] = key.split("|").map(Number);
    if (q < -0.004) { report.skips.push({ table: "tbl_item_stock", oldId: key, reason: `negative before ${FROM} (${q.toFixed(2)}): opened at 0` }); continue; }
    if (q > 0.004) openAt.set(s, [...(openAt.get(s) ?? []), { a, q }]);
  }
  const allOpening = after ? [] : [...openAt.values()].flat();
  if (allOpening.length) {
    receive(allOpening.map((l) => ({ ...l, price: lastPrice.get(l.a) ?? null })), opening, actor.id, { opening: true, reference: "OLD SYSTEM", note: `Stock held on ${FROM}, from the old system` });
    for (const [s, lines] of openAt) {
      const place = await siteOf(s);
      if (!place || place === CENTRAL) continue;
      transfer(place, lines.map((l) => ({ ...l, got: null })), opening, opening, actor.id, `Opening stock on ${FROM}, from the old system`)();
    }
  }

  // ── 2. Pair the transfers: each TO line with its out row and its in row ──
  const histIns = ins.filter((r) => r.d >= FROM && packs.has(r.a));
  const histOuts = outs.filter((r) => r.d >= FROM && packs.has(r.a));
  const usedIn = new Set<number>(), usedOut = new Set<number>();
  const byKey = <T extends { a: number; s: number }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(`${r.a}|${r.s}`, [...(m.get(`${r.a}|${r.s}`) ?? []), r]);
    return m;
  };
  const insBy = byKey(histIns), outsBy = byKey(histOuts.filter((r) => !r.code || r.s === 1));
  const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400_000;
  type Pair = { to: ToRow | null; out: OutRow | null; in: InRow | null; a: number; from: number; dest: number };
  const pairs: Pair[] = [];
  for (const t of tos) {
    if (!packs.has(t.a)) continue;
    const o = (outsBy.get(`${t.a}|${t.from}`) ?? []).filter((r) => !usedOut.has(r.id) && Math.abs(r.q - t.q) < 0.01 && daysApart(r.d, t.d) <= 3)
      .sort((x, y) => daysApart(x.d, t.d) - daysApart(y.d, t.d))[0];
    const want = t.recv ?? t.q;
    const i = (insBy.get(`${t.a}|${t.to}`) ?? []).filter((r) => !usedIn.has(r.id) && Math.abs(r.q - want) < 0.01 && r.d >= (o?.d ?? t.d) && daysApart(r.d, t.rd ?? t.d) <= 7)
      .sort((x, y) => daysApart(x.d, t.rd ?? t.d) - daysApart(y.d, t.rd ?? t.d))[0];
    if (o) usedOut.add(o.id);
    if (i) usedIn.add(i.id);
    pairs.push({ to: t, out: o ?? null, in: i ?? null, a: t.a, from: t.from, dest: t.to });
  }
  // Second pass: an out with no document and an in elsewhere, same pack and quantity, within a week.
  for (const o of histOuts.filter((r) => !usedOut.has(r.id) && !r.code)) {
    const i = histIns.filter((r) => !usedIn.has(r.id) && r.a === o.a && r.s !== o.s && Math.abs(r.q - o.q) < 0.01 && r.d >= o.d && daysApart(r.d, o.d) <= 7)
      .sort((x, y) => daysApart(x.d, o.d) - daysApart(y.d, o.d))[0];
    if (!i) continue;
    usedOut.add(o.id); usedIn.add(i.id);
    pairs.push({ to: null, out: o, in: i, a: o.a, from: o.s, dest: i.s });
  }

  // ── 3. Every event, in date order ──
  type Event = { d: string; order: number; key: number; run: (when: Date) => Promise<void> | void };
  const events: Event[] = [];
  const ORDER = { receipt: 1, transferIn: 2, returnIn: 3, foundIn: 4, transferOut: 5, returnOut: 6, sale: 7, takenOut: 8 } as const;

  // Receipts at central, one per old document and day.
  const receipts = new Map<string, InRow[]>();
  const directs = new Map<string, InRow[]>();
  for (const r of histIns) {
    if (usedIn.has(r.id)) continue;
    const doc = r.no ?? (r.ord ? `old order ${r.ord}` : `old in ${r.id}`);
    if (r.s === 1) receipts.set(`${doc}|${r.d}`, [...(receipts.get(`${doc}|${r.d}`) ?? []), r]);
    else if (r.supp) directs.set(`${doc}|${r.d}|${r.s}`, [...(directs.get(`${doc}|${r.d}|${r.s}`) ?? []), r]);
    else events.push({ d: r.d, order: ORDER.foundIn, key: r.id, run: async (when) => {
      const place = await siteOf(r.s);
      if (!place) return void report.skip("tbl_po_transaction", r.id, `site ${r.s} was not carried over`);
      for (const part of split(r.a, r.q)) adjust(place, part.unit.id, part.c, when, "received without a document", user(r.user));
    } });
  }
  for (const [key, rows] of receipts) {
    const [doc] = key.split("|");
    events.push({ d: rows[0].d, order: ORDER.receipt, key: rows[0].id, run: (when) => void receive(
      rows.map((r) => ({ a: r.a, q: r.q, price: (r.priceId && orderPrice.get(r.priceId)) || lastPrice.get(r.a) || null })),
      when, user(rows[0].user), { reference: doc, supplier: rows[0].supp ? supplierMap.get(String(rows[0].supp))?.newId ?? null : null, note: "From the old system" },
    ) });
  }
  for (const [key, rows] of directs) {
    const [doc, , s] = key.split("|");
    events.push({ d: rows[0].d, order: ORDER.receipt, key: rows[0].id, run: async (when) => {
      const place = await siteOf(Number(s));
      if (!place || place === CENTRAL) return void rows.forEach((r) => report.skip("tbl_po_transaction", r.id, `site ${r.s} was not carried over`));
      const lines = rows.map((r) => ({ a: r.a, q: r.q, price: (r.priceId && orderPrice.get(r.priceId)) || lastPrice.get(r.a) || null }));
      receive(lines, when, user(rows[0].user), { reference: doc, supplier: rows[0].supp ? supplierMap.get(String(rows[0].supp))?.newId ?? null : null, note: "Delivered straight to the site in the old system" });
      transfer(place, lines.map((l) => ({ a: l.a, q: l.q, got: null })), when, when, user(rows[0].user), `${doc}: delivered straight to the site in the old system`)();
    } });
  }

  // Transfers from central, grouped per old TO document (or per synthetic pair).
  const toDocs = new Map<string, Pair[]>();
  for (const p of pairs) {
    if (p.from === 1 && p.dest !== 1) toDocs.set(p.to ? `${p.to.no}|${p.dest}` : `pair ${p.out!.id}`, [...(toDocs.get(p.to ? `${p.to.no}|${p.dest}` : `pair ${p.out!.id}`) ?? []), p]);
    else {
      // From a site (back to central, or to another site): out where it left, in where it arrived.
      const label = p.to ? p.to.no : `old out ${p.out!.id}`;
      if (p.out) events.push({ d: p.out.d, order: ORDER.returnOut, key: p.out.id, run: async (when) => {
        const place = await siteOf(p.from);
        if (!place) return;
        for (const part of split(p.a, p.out!.q)) adjust(place, part.unit.id, -part.c, when, `sent to ${p.dest === 1 ? "central" : `site ${p.dest}`} (${label})`, user(p.out!.user));
      } });
      if (p.in) events.push({ d: p.in.d, order: ORDER.returnIn, key: p.in.id, run: async (when) => {
        const place = await siteOf(p.dest);
        if (!place) return;
        for (const part of split(p.a, p.in!.q)) adjust(place, part.unit.id, part.c, when, `came back from site ${p.from} (${label})`, user(p.in!.user));
      } });
    }
  }
  const arrivals = new Map<string, () => void>();
  for (const [key, list] of toDocs) {
    const first = list[0];
    const sent = list.find((p) => p.out)?.out?.d ?? first.to?.d ?? first.in?.d;
    if (!sent) continue;
    const anyOut = list.some((p) => p.out || p.in);
    const waiting = !anyOut && list.every((p) => p.to?.status === 21);
    const receivedDay = list.map((p) => p.in?.d).filter(Boolean).sort().at(-1) ?? null;
    if (receivedDay && receivedDay > sent) {
      events.push({ d: receivedDay, order: ORDER.transferIn, key: first.in?.id ?? first.to?.id ?? 0, run: () => { arrivals.get(key)?.(); arrivals.delete(key); } });
    }
    events.push({ d: sent, order: ORDER.transferOut, key: first.out?.id ?? first.to?.id ?? 0, run: async (when) => {
      const place = await siteOf(first.dest);
      if (!place || place === CENTRAL) return void report.skip("tbl_reg_po", key, `site ${first.dest} was not carried over`);
      // A line counts when central sent it or the site received it (the old system sometimes wrote only one half).
      const lines = list.filter((p) => waiting || p.out || p.in).map((p) => ({ a: p.a, q: p.out?.q ?? p.in?.q ?? p.to!.q, got: waiting ? null : (p.in?.q ?? 0) }));
      if (!lines.length) return;
      const no = first.to?.no ?? `old out ${first.out!.id}`;
      // Received: dated when the site took it in (the same moment's order keeps it after the out).
      const receivedAt = receivedDay ? at(receivedDay, receivedDay === sent ? 9 : 7, list.length) : null;
      const arrive = transfer(place, lines, when, receivedAt, user(first.out?.user ?? first.to?.user ?? null),
        waiting ? `${no}: waiting in the old system` : `${no}: from the old system${first.to ? "" : " (no TO document)"}`, waiting ? "pending" : "received");
      // Taken in the day the site received it: the same day at once, a later day as its own event then.
      if (!receivedDay || receivedDay <= sent) arrive(); else arrivals.set(key, arrive);
      if (waiting) report.skips.push({ table: "tbl_reg_po", oldId: no, reason: "OPEN: a transfer still waiting in the old system — carried over as pending, approve and receive it in the app" });
    } });
  }
  // TO lines in central's out-rows but sent from documents nobody paired: their outs fall to "taken out" below.

  // Sales at sites, one per receipt (trans_code); sales at central and outs with no document are taken out by a count.
  const sales = new Map<string, OutRow[]>();
  for (const r of histOuts) {
    if (usedOut.has(r.id)) continue;
    if (r.code && r.s !== 1) sales.set(`${r.s}|${r.code}`, [...(sales.get(`${r.s}|${r.code}`) ?? []), r]);
    else events.push({ d: r.d, order: ORDER.takenOut, key: r.id, run: async (when) => {
      const place = await siteOf(r.s);
      if (!place) return void report.skip("tbl_transaction", r.id, `site ${r.s} was not carried over`);
      const reason = r.code ? "sold at central in the old system" : "taken out without a document";
      for (const part of split(r.a, r.q)) {
        const unit = part.unit;
        const short = part.c - held(place, unit.id);
        if (short > 0) adjust(place, unit.id, short, when, "stock found: the old system took out more than it held", user(r.user));
        adjust(place, unit.id, -part.c, when, reason, user(r.user));
      }
    } });
  }
  for (const [key, rows] of sales) {
    events.push({ d: rows[0].d, order: ORDER.sale, key: rows[0].id, run: async (when) => {
      const place = await siteOf(rows[0].s);
      if (!place || place === CENTRAL) return void rows.forEach((r) => report.skip("tbl_transaction", r.id, `site ${r.s} was not carried over`));
      const by = user(rows[0].user);
      const saleId = randomUUID();
      const clientId = rows.map((r) => r.client && clientMap.get(String(r.client))?.newId).find(Boolean) ?? null;
      const total = rows.reduce((s, r) => s + Number(r.amount), 0);
      const discount = rows.reduce((s, r) => s + Number(r.disc), 0);
      out.sales.push({
        id: saleId, saleNo: number("lubbay-sale", "BS", when), siteId: place, saleDate: new Date(`${rows[0].d}T00:00:00Z`), clientId,
        plate: rows.map((r) => r.plate).find(Boolean) ?? null, discount: discount.toFixed(2), total: total.toFixed(2),
        note: `Old system ${key.split("|")[1]}`, status: "approved", createdBy: by, approvedBy: by, approvedAt: when, createdAt: when,
      });
      // Paid per account; CREDIT stays unpaid, on the client.
      const paid = new Map<string, number>();
      for (const r of rows) {
        const account = r.pay ? accountMap.get(String(r.pay))?.newId : undefined;
        if (account === CREDIT) { if (!clientId) tally.creditNoClient++; continue; }
        if (!account) { tally.noAccount++; continue; }
        paid.set(account, (paid.get(account) ?? 0) + Number(r.amount) - Number(r.disc));
      }
      for (const [accountId, amount] of paid) if (amount > 0) out.salePayments.push({ id: randomUUID(), saleId, accountId, amount: amount.toFixed(2), reference: null });
      for (const r of rows) {
        const p = packs.get(r.a)!;
        // Typed in the smallest unit at the old per-unit price, as the old till did; taken from the old pack's own unit alone.
        const unit = p.small;
        const c = baseOf(r.a, r.q);
        if (c <= 0) continue;
        // As recorded: the litres / pieces sold, at the price per litre / piece.
        const qty = c / 100;
        const lineId = randomUUID();
        out.saleLines.push({
          id: lineId, saleId, itemId: unit.itemId, itemUnitId: unit.id, quantity: qty.toFixed(2), factor: 1,
          unitPrice: (Number(r.amount) / qty).toFixed(2), priceFrom: ownPrice.has(`${r.s}|${r.a}`) ? "site" : "default", total: Number(r.amount).toFixed(2), isService: p.isService,
        });
        if (p.isService) continue;
        for (const pick of take(place, p.unit.id, c, by, when)) {
          out.salePicks.push({ id: randomUUID(), lineId, batchId: pick.batch.id, quantity: dq(pick.c) });
          move(place, pick.batch, "sale", -pick.c, { saleId }, by, when);
        }
      }
    } });
  }

  events.sort((x, y) => x.d.localeCompare(y.d) || x.order - y.order || x.key - y.key);
  let n = 0;
  for (const e of events) await e.run(at(e.d, 6 + e.order, ++n % 3000));

  // ── 4. Line every pack up with the old balance, at every place ──
  const closeAt = new Date();
  const want = new Map<string, number>(); // pack|place → hundredths of the base measure
  for (const b of balances) {
    const p = packs.get(b.a);
    const place = p && await siteOf(b.s);
    if (!p || !place || p.isService) continue;
    const k = `${p.unit.id}|${place}`;
    want.set(k, (want.get(k) ?? 0) + baseOf(b.a, Number(b.q)));
  }
  const places = new Set<string>([CENTRAL, ...sites.keys()]);
  const packUnits = new Set([...packs.values()].filter((p) => !p.isService).map((p) => p.unit.id));
  let closed = 0;
  for (const unitId of packUnits) for (const place of places) {
    const diff = (want.get(`${unitId}|${place}`) ?? 0) - held(place, unitId);
    if (!diff) continue;
    closed++;
    adjust(place, unitId, diff, closeAt, after ? "lined up with the old balance at the top-up" : "lined up with the old balance at the switch", actor.id);
  }

  // ── 5. Write it all ──
  for (const doc of countDocs.values()) {
    for (const [unitId, line] of doc.lines) {
      const unit = unitById.get(unitId)!;
      out.countLines.push({ id: randomUUID(), countId: doc.id, itemId: unit.itemId, itemUnitId: unitId, theory: dq(line.theory), physical: dq(line.physical), comment: null });
    }
  }
  const chunked = async (rows: Record<string, unknown>[], write: (data: Record<string, unknown>[]) => Promise<unknown>) => {
    for (let i = 0; i < rows.length; i += 1000) await write(rows.slice(i, i + 1000));
  };
  /* eslint-disable @typescript-eslint/no-explicit-any */
  await chunked(out.receipts, (data) => tx.lubBayReceipt.createMany({ data: data as any }));
  await chunked(out.receiptLines, (data) => tx.lubBayReceiptLine.createMany({ data: data as any }));
  await chunked([...batches.values()].filter((b) => !start.central.has(b.id)).map((b) => ({
    id: b.id, itemId: b.itemId, itemUnitId: b.unitId, origin: b.origin, receiptLineId: b.receiptLineId, parentBatchId: b.parentBatchId,
    reference: b.reference, unitCost: b.cost === null ? null : b.cost.toFixed(4), received: dq(b.receivedC), onHand: dq(b.centralC), createdAt: b.createdAt,
  })), (data) => tx.lubBayBatch.createMany({ data: data as any }));
  // A top-up: batches already there that central gave from or took back.
  for (const [id, c] of start.central) {
    const b = batches.get(id)!;
    if (b.centralC !== c) await tx.lubBayBatch.update({ where: { id }, data: { onHand: dq(b.centralC) } });
  }
  await chunked(out.transfers, (data) => tx.lubBayTransfer.createMany({ data: data as any }));
  await chunked(out.transferLines, (data) => tx.lubBayTransferLine.createMany({ data: data as any }));
  await chunked(out.transferPicks, (data) => tx.lubBayTransferPick.createMany({ data: data as any }));
  await chunked(out.counts, (data) => tx.lubBayCount.createMany({ data: data as any }));
  await chunked(out.countLines, (data) => tx.lubBayCountLine.createMany({ data: data as any }));
  await chunked(out.sales, (data) => tx.lubBaySale.createMany({ data: data as any }));
  await chunked(out.saleLines, (data) => tx.lubBaySaleLine.createMany({ data: data as any }));
  await chunked(out.salePicks, (data) => tx.lubBaySalePick.createMany({ data: data as any }));
  await chunked(out.salePayments, (data) => tx.lubBaySalePayment.createMany({ data: data as any }));
  await chunked(moves as unknown as Record<string, unknown>[], (data) => tx.lubBayStockMove.createMany({ data: data as any }));
  const siteRows: Record<string, unknown>[] = [];
  for (const [siteId, byUnit] of sites) for (const m of byUnit.values()) for (const [batchId, c] of m) {
    const had = start.site.get(`${siteId}|${batchId}`);
    if (had === undefined) siteRows.push({ id: randomUUID(), siteId, batchId, itemId: batches.get(batchId)!.itemId, quantity: dq(c) });
    else if (had !== c) await tx.lubBaySiteStock.update({ where: { siteId_batchId: { siteId, batchId } }, data: { quantity: dq(c) } });
  }
  await chunked(siteRows, (data) => tx.lubBaySiteStock.createMany({ data: data as any }));
  /* eslint-enable @typescript-eslint/no-explicit-any */
  // The app's counters carry on after the history.
  for (const [key, value] of seq) {
    const [name, period] = key.split("|");
    if (!name.startsWith("lubbay-")) continue;
    await tx.numberSequence.upsert({ where: { name_period: { name, period } }, create: { name, period, value }, update: { value } });
  }
  // Every site that held or sold stock sells it: SiteItem, as the stock step did.
  const siteItems = new Map<string, Set<string>>();
  for (const [siteId, byUnit] of sites) for (const unitId of byUnit.keys()) {
    const s = siteItems.get(siteId) ?? new Set<string>();
    s.add(unitById.get(unitId)!.itemId);
    siteItems.set(siteId, s);
  }
  for (const [siteId, itemSet] of siteItems) {
    const have = new Set((await tx.siteItem.findMany({ where: { siteId }, select: { itemId: true } })).map((r) => r.itemId));
    const add = [...itemSet].filter((i) => !have.has(i));
    if (add.length) await tx.siteItem.createMany({ data: add.map((itemId) => ({ siteId, itemId, createdBy: actor.id })), skipDuplicates: true });
  }

  report.counts.created += out.receipts.length + out.transfers.length + out.sales.length + out.counts.length;
  report.skips.push({
    table: "lubbay_history", oldId: "summary",
    reason: `${after ? `top-up after sale ${after.tx}, stock-in ${after.po}, document ${after.reg}` : `from ${FROM}`}: ${out.receipts.length} receipts, ${out.transfers.length} transfers, ${out.sales.length} sales (${out.saleLines.length} lines), `
      + `${out.counts.length} stock counts, ${moves.length} ledger rows; ${tally.found} times stock was found before an old out; `
      + `${tally.shortTransfers} transfer picks short; ${closed} product/places lined up at the end; `
      + `${tally.creditNoClient} credit lines with no client; ${tally.noAccount} lines with no account`,
  });
  for (const line of tally.foundLines) report.skips.push({ table: "lubbay_history", oldId: "found", reason: line });
}
