/**
 * Phase 4 — the old fuel sales (tbl_transaction, fuel products, status 1) from
 * HISTORY_FROM, written as the new POS writes a confirmed sale:
 *
 *   GeneralTransaction            the sale (code, product, tank, pump, nozzle, client, card, plate,
 *                                 litres, price, amount, discount, subsidy, shift, who, when, EBM slip)
 *   GeneralTransactionPayment     how it was paid: a card sale to the CARD account, a voucher to the
 *                                 COUPON account (as the POS does), the rest to their mapped account
 *   FuelSale + FuelSalePayment    the same sale as the Fuel sales pages and report read it
 *   CuveTransaction (sold, OUT)   the litres out of the tank
 *   CardCopyTransaction (PAYMENT, OUT)  a card sale, on the card it was paid with
 *
 * Balances are NOT moved: a card's balance and a tank's stock are copied from the
 * old system as they stand (clients step, tank-levels in phase 5), so these rows
 * are the history behind them, never taken off a second time.
 *
 * Old → new:
 *   trans_code            → transactionCode (OLD-<trans_id> when empty, <code>-<trans_id> when repeated)
 *   tank/pump/nozzle_id   → cuveId/pumpId/nozzleId. A sale with none (the voucher sales: the old
 *                           system kept no pump for them) is placed, in this order, on:
 *                             1. its tbl_nozzle_trans row;
 *                             2. a nozzle of that product the seller was rostered on that shift and day
 *                                (or the day before, for a night shift that crossed midnight);
 *                             3. a nozzle of that product anyone was rostered on at that site shift that day;
 *                             4. the site's tank of that product, on its first nozzle.
 *                           Where it came from is counted in the summary; none is dropped without a reason.
 *   the product           → itemId (the tank's; for a placed sale, the old item assign's)
 *   the tank's site       → siteId
 *   client_id, card_id    → clientId, cardCopyId (card_id is a tbl_card_copy id)
 *   plate_no              → platNumber; image / plate_image → displayPictureUrl / platePictureUrl,
 *                           the old server's address (the files stay there; 404.png = none)
 *   quantity/price/amount → as they are: `amount` is what was charged, even where it is not quantity × price
 *   discount_amt          → discountAmount, discountRate = % of the amount (the new rate is a percentage)
 *   subsidy_rate/amt      → subsidyRate/subsidyAmount, subsidyId = the subsidy in force for the product that day
 *   shift_id              → shiftId (tbl_shift_site, phase 3). A sale with none (the vouchers) takes the
 *                           site shift whose old hours at that site cover the sale's time, and the rota
 *                           day that shift started on (a night shift after midnight: the day before)
 *   user_id               → doneBy (the migration's user when that person was not carried over)
 *   createdAt (Kigali time) → createdAt/confirmedAt in UTC; trans_date (or createdAt's day) → FuelSale.dateOn
 *   print_status, app_version, reason, comment, ebm_slip_no → printStatus, appVersion, reason, comments, ebmSlipNo
 *
 * Every old sale is kept in legacy_id_map (tbl_transaction → GeneralTransaction), for the
 * invoices, discounts and subsidy ledgers that point at it — and so a second run (say on a
 * fresher export loaded over the same map) adds only the sales it has not carried over yet.
 */
import { randomUUID } from "node:crypto";
import { HISTORY_FROM, LEGACY_DB, migrationActor, oldImageUrl, readOld, type IdMap, type Report, type Tx } from "../context.js";

type Old = {
  id: number; code: string | null; tank: number | null; pump: number | null; nozzle: number | null;
  ntank: number | null; npump: number | null; nnozzle: number | null;
  client: number | null; card: number | null; plate: string | null; image: string | null; display: string | null;
  quantity: number; price: number; amount: number; site: number; discount: number | null; pay: number | null;
  user: number | null; shift: string | null; created: Date; tdate: Date | null; reason: string | null; comment: string | null;
  print: number | null; app: string | null; subRate: number | null; subAmt: number | null; ebm: string | null; assign: number | null;
};

const KIGALI_HOURS = 2;
const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const day = (d: Date) => d.toISOString().slice(0, 10);
/** Old datetimes are Kigali wall-clock time read as if UTC: put them back in UTC. */
const utc = (d: Date) => new Date(d.getTime() - KIGALI_HOURS * 3600_000);

/** The note on a card payment this step writes: how a top-up finds what it added. */
export const OLD_SALE_ON_CARD = "Old system sale";

export async function migrateFuelHistory(tx: Tx, ids: IdMap, report: Report) {
  if (!(await ids.has("legacy_rota", "done"))) throw new Error("run phase-3 (shifts and rota) first: every sale names its site shift");
  const actor = await migrationActor(tx);

  const [cuves, pumps, nozzles, sites, clients, copies, users, shiftSites, accounts, assigns, done] = await Promise.all([
    ids.all("tbl_cuve"), ids.all("tbl_pomp"), ids.all("tbl_nozzle"), ids.all("tbl_sites"), ids.all("tbl_clients"),
    ids.all("tbl_card_copy"), ids.all("tbl_users"), ids.all("tbl_shift_site"), ids.all("tbl_accounts"),
    ids.all("tbl_item_assign"), ids.all("tbl_transaction"),
  ]);
  const unitItem = new Map((await tx.itemUnit.findMany({ select: { id: true, itemId: true } })).map((u) => [u.id, u.itemId]));
  const tankInfo = new Map((await tx.tblCuve.findMany({ select: { id: true, siteId: true, itemId: true } })).map((c) => [c.id, c]));
  const nozzleList = await tx.tblNozzle.findMany({ select: { id: true, pumpId: true, cuveId: true, displayId: true }, orderBy: [{ displayId: "asc" }, { id: "asc" }] });
  const nozzleInfo = new Map(nozzleList.map((n) => [n.id, n]));
  // The rota, for a sale with no pump: who was on which nozzles, per site shift and day.
  const rostered = new Map<string, string[]>(); // `${siteShiftId}|${day}|${userId}` and `${siteShiftId}|${day}|*` → nozzle ids
  for (const t of await tx.tblTimeTable.findMany({
    select: { userId: true, siteShiftId: true, dateOn: true, tblPumpAttendants: { select: { pumpAttendantNozzles: { select: { nozzleId: true } } } } },
  })) {
    const list = t.tblPumpAttendants.flatMap((p) => p.pumpAttendantNozzles.map((n) => n.nozzleId));
    if (!list.length) continue;
    for (const who of [t.userId, "*"]) {
      const k = `${t.siteShiftId}|${day(t.dateOn)}|${who}`;
      rostered.set(k, [...(rostered.get(k) ?? []), ...list]);
    }
  }
  const ofProduct = (list: string[] | undefined, itemId: string, siteId: string) =>
    list?.map((id) => nozzleInfo.get(id)).find((n) => n && tankInfo.get(n.cuveId)?.itemId === itemId && tankInfo.get(n.cuveId)?.siteId === siteId);
  const siteTankNozzle = (itemId: string, siteId: string) =>
    nozzleList.find((n) => tankInfo.get(n.cuveId)?.itemId === itemId && tankInfo.get(n.cuveId)?.siteId === siteId);
  // Old hours per site shift (the old system kept them per site), to find the shift a sale fell in.
  const hours = new Map<string, Array<{ id: string; start: string; end: string }>>(); // new siteId → its site shifts
  for (const h of await readOld<{ id: number; site: number; start: string; end: string }>(tx,
    "SELECT ssiteId id, site_id site, TIME_FORMAT(start_at, '%H:%i') start, TIME_FORMAT(end_at, '%H:%i') end FROM {old}.tbl_shift_site")) {
    const id = shiftSites.get(String(h.id))?.newId, site = sites.get(String(h.site))?.newId;
    if (id && site) hours.set(site, [...(hours.get(site) ?? []), { id, start: h.start, end: h.end }]);
  }
  /** The site shift a sale at this Kigali wall-clock time fell in, and the day that shift started. */
  const shiftAt = (siteId: string, at: Date) => {
    const t = at.toISOString().slice(11, 16), on = day(at);
    for (const h of hours.get(siteId) ?? []) {
      if (h.start < h.end ? t >= h.start && t < h.end : t >= h.start) return { id: h.id, on };
      if (h.start > h.end && t < h.end) return { id: h.id, on: dayBefore(on) };
    }
    return undefined;
  };
  const dayBefore = (d: string) => day(new Date(Date.parse(`${d}T00:00:00Z`) - 86400_000));
  const cardLabel = new Map((await tx.cardCopy.findMany({
    select: { id: true, card: { select: { cardNumber: true, serialNumber: true } }, copyCard: { select: { cardNumber: true, serialNumber: true } } },
  })).map((c) => [String(c.id), (c.copyCard?.cardNumber ?? c.card.cardNumber ?? c.copyCard?.serialNumber ?? c.card.serialNumber ?? String(c.id))]));
  const account = async (type: "card" | "coupon") => (await tx.companyAccount.findFirst({ where: { type, status: "active", siteId: null }, orderBy: { createdAt: "asc" }, select: { id: true } }))?.id;
  const CARD = await account("card"), COUPON = await account("coupon");
  if (!CARD || !COUPON) throw new Error("the new system needs an active CARD and COUPON company account (as the POS does)");
  const subsidies = await tx.subsidy.findMany({ select: { id: true, itemId: true, siteId: true, from: true, to: true }, orderBy: { createdAt: "desc" } });
  const subsidyOf = (itemId: string, siteId: string, on: string) =>
    subsidies.find((s) => s.itemId === itemId && s.siteId === siteId && day(s.from) <= on && day(s.to) >= on)?.id
    ?? subsidies.find((s) => s.itemId === itemId && s.siteId === null && day(s.from) <= on && day(s.to) >= on)?.id ?? null;

  const rows = await readOld<Old>(tx, `
    SELECT t.trans_id id, t.trans_code code, t.tank_id tank, t.pump_id pump, t.nozzle_id nozzle,
      n.tank ntank, n.pump npump, n.nozzle nnozzle,
      t.client_id client, t.card_id card, t.plate_no plate, t.plate_image image, t.image display,
      t.quantity, t.price, t.amount, t.site_id site, t.discount_amt discount, t.pay_mode pay, t.user_id user, t.shift_id shift,
      t.createdAt created, t.trans_date tdate, t.reason, t.comment, t.print_status print, t.app_version app,
      t.subsidy_rate subRate, t.subsidy_amt subAmt, t.ebm_slip_no ebm, t.assign_id assign
    FROM {old}.tbl_transaction t
    JOIN {old}.tbl_item_assign a ON a.assign_id = t.assign_id
    JOIN {old}.tbl_ucateg u ON u.ucateg_id = a.catg_id
    JOIN {old}.tbl_categories c ON c.catg_id = u.categ_id
    JOIN {old}.tbl_items i ON i.item_id = c.itm_id AND i.class_item = 1
    LEFT JOIN (SELECT trans_id, MAX(tank_id) tank, MAX(pump_id) pump, MAX(nozzle_id) nozzle FROM {old}.tbl_nozzle_trans WHERE trans_id > 0 GROUP BY trans_id) n
      ON n.trans_id = t.trans_id
    WHERE t.status = 1 AND COALESCE(t.trans_date, DATE(t.createdAt)) >= '${HISTORY_FROM}'
    ORDER BY t.createdAt, t.trans_id`);

  // Codes: kept when unique; repeated or empty ones get the old id.
  const seen = new Map<string, number>();
  for (const r of rows) if (r.code?.trim()) seen.set(r.code.trim(), (seen.get(r.code.trim()) ?? 0) + 1);
  const taken = new Set((await tx.generalTransaction.findMany({ select: { transactionCode: true } })).map((g) => g.transactionCode));

  const out = {
    sales: [] as Record<string, unknown>[], payments: [] as Record<string, unknown>[], fuelSales: [] as Record<string, unknown>[],
    fuelPayments: [] as Record<string, unknown>[], tank: [] as Record<string, unknown>[], card: [] as Record<string, unknown>[],
    map: [] as Array<[number, string]>,
  };
  const tally = { shiftFromTime: 0, already: 0, fromNozzleTrans: 0, fromSellerRota: 0, fromSiteRota: 0, fromSiteTank: 0, noTank: 0, siteDiffers: 0, cardMissing: 0, noUser: 0, noShift: 0, amountDiffers: 0, images: 0, vouchers: 0, noAccount: 0 };
  for (const r of rows) {
    if (done.has(String(r.id))) { tally.already++; report.existing(); continue; }
    const userId = (r.user && users.get(String(r.user))?.newId) || null;
    let shiftId = r.shift ? shiftSites.get(String(r.shift))?.newId ?? null : null;
    const dateOn = r.tdate ? day(new Date(r.tdate)) : day(new Date(r.created));
    let rotaDay: string | undefined; // the day the sale's shift started, when found by its time
    if (!shiftId) {
      const siteOf = sites.get(String(r.site))?.newId;
      const found = siteOf ? shiftAt(siteOf, new Date(r.created)) : undefined;
      if (found) { shiftId = found.id; rotaDay = found.on; tally.shiftFromTime++; }
    }
    let cuveId = cuves.get(String(r.tank || ""))?.newId;
    let pumpId = pumps.get(String(r.pump || ""))?.newId;
    let nozzleId = nozzles.get(String(r.nozzle || ""))?.newId;
    if (!cuveId || !pumpId || !nozzleId) {
      // No pump on the sale itself: place it (see the header), most certain first.
      const itemId = unitItem.get(assigns.get(String(r.assign ?? ""))?.newId ?? "");
      const siteOf = sites.get(String(r.site))?.newId;
      const fromTrans = nozzles.get(String(r.nnozzle || ""))?.newId;
      let n: { id: string; pumpId: string; cuveId: string } | undefined, how: keyof typeof tally = "noTank";
      if (fromTrans) { n = nozzleInfo.get(fromTrans); how = "fromNozzleTrans"; }
      if (!n && itemId && siteOf && shiftId) {
        const days = rotaDay ? [rotaDay] : [dateOn, dayBefore(dateOn)];
        const byUser = (d: string) => ofProduct(rostered.get(`${shiftId}|${d}|${userId}`), itemId, siteOf);
        const anyone = (d: string) => ofProduct(rostered.get(`${shiftId}|${d}|*`), itemId, siteOf);
        if ((n = (userId ? days.map(byUser).find(Boolean) : undefined))) how = "fromSellerRota";
        else if ((n = days.map(anyone).find(Boolean))) how = "fromSiteRota";
      }
      if (!n && itemId && siteOf && (n = siteTankNozzle(itemId, siteOf))) how = "fromSiteTank";
      if (!n) {
        tally.noTank++;
        report.reject("tbl_transaction", r.id, `no pump on the sale, and ${!itemId ? `its product (assign ${r.assign}) was not carried over` : !siteOf ? `its site ${r.site} was not carried over` : "its site has no tank of that product"}`);
        continue;
      }
      tally[how]++;
      nozzleId = n.id; pumpId = n.pumpId; cuveId = n.cuveId;
    }
    const tank = tankInfo.get(cuveId)!;
    const siteId = tank.siteId;
    if (sites.get(String(r.site))?.newId !== siteId) tally.siteDiffers++;
    const quantity = Number(r.quantity), amount = Number(r.amount), price = Number(r.price);
    if (Math.abs(amount - quantity * price) > 50) tally.amountDiffers++;
    const createdAt = utc(new Date(r.created));
    const clientId = r.client ? clients.get(String(r.client))?.newId ?? null : null;
    const copy = Number(r.card) > 0 ? copies.get(String(r.card))?.newId : undefined;
    if (Number(r.card) > 0 && !copy) tally.cardMissing++;
    if (!userId) tally.noUser++;
    if (!shiftId) tally.noShift++;
    if (oldImageUrl(r.image) || oldImageUrl(r.display)) tally.images++;

    const code0 = r.code?.trim();
    let code = !code0 ? `OLD-${r.id}` : (seen.get(code0)! > 1 ? `${code0}-${r.id}` : code0);
    if (taken.has(code)) code = `${code}-OLD${r.id}`;
    taken.add(code);

    const discount = Number(r.discount ?? 0);
    const subAmt = Number(r.subAmt ?? 0), subRate = Number(r.subRate ?? 0);
    // Paid with: the card, a voucher, or the account the old pay mode maps to.
    const pay = Number(r.pay ?? 0);
    let accountId: string | undefined, reference: string | null = null;
    if (Number(r.card) > 0) { accountId = CARD; reference = copy ? `Card ${cardLabel.get(copy) ?? copy}` : `Card (old card copy ${r.card}, not carried over)`; }
    else if (pay === 19) { accountId = COUPON; reference = "Voucher (old system)"; tally.vouchers++; }
    else { const a = accounts.get(String(pay))?.newId; accountId = a && a !== "credit" ? a : undefined; }
    if (!accountId) { tally.noAccount++; report.skips.push({ table: "tbl_transaction", oldId: String(r.id), reason: `pay mode ${pay} has no account: recorded with no payment` }); }

    const id = randomUUID(), fuelSaleId = randomUUID();
    const by = userId ?? actor.id;
    const subsidyId = subAmt > 0 ? subsidyOf(tank.itemId, siteId, dateOn) : null;
    const columns = {
      quantity: money(quantity), unitPrice: money(price), amount: money(amount),
      discountAmount: money(discount), discountRate: money(amount > 0 ? (discount / amount) * 100 : 0),
      subsidyId, subsidyRate: money(subAmt > 0 ? subRate || subAmt / quantity : 0), subsidyAmount: money(subAmt),
    };
    out.sales.push({
      id, transactionCode: code, itemId: tank.itemId, cuveId, pumpId, nozzleId, clientId, cardCopyId: copy ? BigInt(copy) : null,
      platNumber: r.plate?.trim() || null, siteId, ...columns, shiftId, doneBy: userId,
      reason: r.reason || null, comments: r.comment || null, printStatus: Number(r.print) > 0, appVersion: r.app || null,
      ebmSlipNo: r.ebm?.trim() || null, platePictureUrl: oldImageUrl(r.image), displayPictureUrl: oldImageUrl(r.display), status: "confirmed", confirmedAt: createdAt, createdAt,
    });
    if (accountId) out.payments.push({ id: randomUUID(), transactionId: id, accountId, amount: money(amount), reference, createdAt });
    out.fuelSales.push({
      id: fuelSaleId, siteId, nozzleId, pumpId, shiftId, ...columns, note: `Old system sale ${code}`, createdBy: by,
      dateOn: new Date(`${dateOn}T00:00:00Z`), createdAt,
    });
    if (accountId) out.fuelPayments.push({ saleId: fuelSaleId, accountId, amount: money(amount), reference, createdAt });
    out.tank.push({ id: randomUUID(), cuveId, quantity: money(quantity), type: "sold", direction: "OUT", createdBy: by, generalTransactionId: id, saleId: fuelSaleId, createdAt, note: "Old system" });
    if (copy) out.card.push({ carfdCopyId: BigInt(copy), type: "PAYMENT", direction: "OUT", amount: money(amount), createdById: by, createdAt, note: OLD_SALE_ON_CARD });
    out.map.push([r.id, id]);
  }

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const chunked = async (list: Record<string, unknown>[], write: (data: any[]) => Promise<unknown>) => {
    for (let i = 0; i < list.length; i += 2000) await write(list.slice(i, i + 2000));
  };
  await chunked(out.sales, (data) => tx.generalTransaction.createMany({ data }));
  await chunked(out.payments, (data) => tx.generalTransactionPayment.createMany({ data }));
  await chunked(out.fuelSales, (data) => tx.fuelSale.createMany({ data }));
  await chunked(out.fuelPayments, (data) => tx.fuelSalePayment.createMany({ data }));
  await chunked(out.tank, (data) => tx.cuveTransaction.createMany({ data }));
  await chunked(out.card, (data) => tx.cardCopyTransaction.createMany({ data }));
  /* eslint-enable @typescript-eslint/no-explicit-any */
  // Old sale → new sale, for what points at it later (invoices, discount and subsidy ledgers).
  for (let i = 0; i < out.map.length; i += 2000) {
    const part = out.map.slice(i, i + 2000);
    await tx.$executeRawUnsafe(
      `INSERT INTO \`${LEGACY_DB}\`.legacy_id_map (old_table, old_id, new_table, new_id, action) VALUES ${part.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
      ...part.flatMap(([old, id]) => ["tbl_transaction", String(old), "GeneralTransaction", id, "created"]));
  }

  report.counts.created += out.sales.length;
  const total = (list: Record<string, unknown>[], k: string) => Math.round(list.reduce((s, r) => s + Number(r[k]), 0));
  report.skips.unshift({ table: "fuel_history", oldId: "summary", reason:
    `from ${HISTORY_FROM}: ${rows.length} old fuel sales, ${tally.already} already carried over → ${out.sales.length} new sales, ${total(out.sales, "quantity")} L, ${total(out.sales, "amount")} RWF; `
    + `${out.payments.length} payments (${out.card.length} on cards, ${tally.vouchers} vouchers), ${out.tank.length} tank movements; `
    + `discount ${total(out.sales, "discountAmount")}, subsidy ${total(out.sales, "subsidyAmount")}; `
    + `with no pump on the old sale, placed from: its nozzle_trans row ${tally.fromNozzleTrans}, the seller's rota ${tally.fromSellerRota}, the site shift's rota ${tally.fromSiteRota}, the site's tank ${tally.fromSiteTank}; ${tally.noTank} could not be placed (rejected, listed); ${tally.cardMissing} card sales whose card copy was not carried over; `
    + `${tally.noUser} by a user not carried over (recorded by the migration); ${tally.shiftFromTime} given their shift by the time of the sale, ${tally.noShift} still with no shift; `
    + `${tally.siteDiffers} where the sale's site is not its tank's (the tank's is used); ${tally.amountDiffers} where amount ≠ quantity × price by more than 50 (kept as charged); `
    + `${tally.images} with pictures linked on the old server; ${tally.noAccount} with no account. Card and tank balances are not moved.` });
}
