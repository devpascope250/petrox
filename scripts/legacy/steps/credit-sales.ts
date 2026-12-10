/**
 * Credit sales (phase 6): the fuel clients took on credit, which the old system
 * kept in tbl_nozzle_trans, apart from the main sales table — never carried over
 * before (decided with the user 2026-12-11). They are the sales the post-paid
 * invoices bill, so they come in first, written as fuel-history writes a sale:
 *
 *   GeneralTransaction   the sale: product, tank, pump, nozzle, client, plate, litres, price,
 *                        amount, discount, subsidy, shift, who; code NT-<transId>
 *   FuelSale             the same sale for the fuel sales pages and report
 *   CuveTransaction      the litres out of the tank (history: tank levels are not moved)
 *   no payment           unpaid: on the client's account, like a CREDIT sale in fuel-history.
 *                        The invoice and its payments (next steps) are what settle it.
 *
 * Which rows: a client, litres, no trans_id (a trans_id row is a voucher, already
 * in tbl_transaction), pay mode CREDIT, status 1 (confirmed by the station).
 * Every other tbl_nozzle_trans row is listed with why, never dropped silently:
 *   status 0 (never confirmed) or 2 (cancelled) credit rows,
 *   TestPump Return rows (fuel put back in the tank, not a sale),
 *   rows with no client and no litres: the shift's takings per pay mode (MoMo, VISA, bank,
 *     cheque, TPE, cash) — the cash report is generated from the sales' payment modes instead.
 * The old row has only the day; the time is the start of its shift that day.
 * A credit sale that matches a card sale on client, plate, litres and day is
 * carried over all the same and listed, for someone to look at.
 */
import { randomUUID } from "node:crypto";
import { HISTORY_FROM, LEGACY_DB, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

type Row = {
  id: number; tank: number | null; pump: number | null; nozzle: number | null; client: number; plate: string | null;
  quantity: unknown; price: unknown; amount: unknown; site: number; discount: unknown; pay: number | null; mode: string | null;
  user: number | null; shift: number | null; day: string; status: number; subRate: unknown; subAmt: unknown; assign: number | null;
  start: string | null; twin: number | null;
};
const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

export async function migrateCreditSales(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_nozzle_trans";
  const actor = await migrationActor(tx);
  const [cuves, pumps, nozzles, clients, users, shiftSites, assigns, done] = await Promise.all([
    ids.all("tbl_cuve"), ids.all("tbl_pomp"), ids.all("tbl_nozzle"), ids.all("tbl_clients"), ids.all("tbl_users"),
    ids.all("tbl_shift_site"), ids.all("tbl_item_assign"), ids.all(table),
  ]);
  const unitItem = new Map((await tx.itemUnit.findMany({ select: { id: true, itemId: true } })).map((u) => [u.id, u.itemId]));
  const tankInfo = new Map((await tx.tblCuve.findMany({ select: { id: true, siteId: true, itemId: true } })).map((c) => [c.id, c]));
  const nozzleList = await tx.tblNozzle.findMany({ select: { id: true, pumpId: true, cuveId: true }, orderBy: { id: "asc" } });
  const nozzleInfo = new Map(nozzleList.map((n) => [n.id, n]));
  const sites = await ids.all("tbl_sites");
  const subsidies = await tx.subsidy.findMany({ select: { id: true, itemId: true, siteId: true, from: true, to: true }, orderBy: { createdAt: "desc" } });
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const subsidyOf = (itemId: string, siteId: string, on: string) =>
    subsidies.find((s) => s.itemId === itemId && s.siteId === siteId && iso(s.from) <= on && iso(s.to) >= on)?.id
    ?? subsidies.find((s) => s.itemId === itemId && s.siteId === null && iso(s.from) <= on && iso(s.to) >= on)?.id ?? null;

  const rows = await readOld<Row>(tx, `
    SELECT n.transId id, n.tank_id tank, n.pump_id pump, n.nozzle_id nozzle, n.client_id client, n.plate_no plate,
      n.quantity, n.price, n.amount, n.site_id site, n.discount_amt discount, n.pay_mode pay, a.acc_mode mode,
      COALESCE(n.user_id, n.approveBy) user, n.shift_id shift, DATE_FORMAT(n.createdAt, '%Y-%m-%d') day, n.status,
      n.subsidy_rate subRate, n.subsidy_amt subAmt, n.assign_id assign, TIME_FORMAT(s.start_at, '%H:%i') start,
      (SELECT MIN(t.trans_id) FROM {old}.tbl_transaction t WHERE t.client_id = n.client_id AND t.plate_no = n.plate_no
         AND ABS(t.quantity - n.quantity) < 0.01 AND COALESCE(t.trans_date, DATE(t.createdAt)) = n.createdAt) twin
    FROM {old}.tbl_nozzle_trans n
    LEFT JOIN {old}.tbl_accounts a ON a.acc_id = n.pay_mode
    LEFT JOIN {old}.tbl_shift_site s ON s.ssiteId = n.shift_id
    WHERE n.trans_id IS NULL OR n.trans_id = 0
    ORDER BY n.createdAt, n.transId`);

  const out = { sales: [] as Record<string, unknown>[], fuelSales: [] as Record<string, unknown>[], tank: [] as Record<string, unknown>[], map: [] as Array<[number, string]> };
  const left = new Map<string, { n: number; amount: number }>();
  const leave = (r: Row, why: string) => {
    report.skip(table, r.id, why);
    const t = left.get(why) ?? { n: 0, amount: 0 };
    left.set(why, { n: t.n + 1, amount: t.amount + Number(r.amount ?? 0) });
  };

  for (const r of rows) {
    if (done.has(String(r.id))) { report.existing(); continue; }
    const mode = (r.mode ?? "").toUpperCase();
    if (!(Number(r.client) > 0) || r.quantity === null) { leave(r, `shift takings per pay mode (${r.mode ?? `pay mode ${r.pay}`}), no client or litres: the cash report is generated from sales`); continue; }
    if (mode.includes("TESTPUMP")) { leave(r, "TestPump Return: fuel put back in the tank, not a sale"); continue; }
    if (mode !== "CREDIT") { leave(r, `client sale paid ${r.mode ?? `pay mode ${r.pay}`} in the per-nozzle table (status ${r.status}): not a credit sale`); continue; }
    if (r.status !== 1) { leave(r, r.status === 2 ? "credit sale cancelled in the old system" : "credit sale never confirmed by the station (status 0)"); continue; }
    if (r.day < HISTORY_FROM) { leave(r, `before ${HISTORY_FROM}`); continue; }

    const clientId = clients.get(String(r.client))?.newId;
    if (!clientId) { report.reject(table, r.id, `client ${r.client} was not carried over`); continue; }
    let nozzleId = nozzles.get(String(r.nozzle ?? ""))?.newId;
    let pumpId = pumps.get(String(r.pump ?? ""))?.newId;
    let cuveId = cuves.get(String(r.tank ?? ""))?.newId;
    if (!nozzleId || !pumpId || !cuveId) {
      const itemId = unitItem.get(assigns.get(String(r.assign ?? ""))?.newId ?? "");
      const siteId = sites.get(String(r.site))?.newId;
      const n = nozzleId ? nozzleInfo.get(nozzleId) : nozzleList.find((x) => tankInfo.get(x.cuveId)?.itemId === itemId && tankInfo.get(x.cuveId)?.siteId === siteId);
      if (!n) { report.reject(table, r.id, "no pump on the sale and no tank of its product at its site"); continue; }
      nozzleId = n.id; pumpId = n.pumpId; cuveId = n.cuveId;
      report.skips.push({ table, oldId: String(r.id), reason: "NOTE no pump on the old row: placed on the site's tank of that product" });
    }
    const tank = tankInfo.get(cuveId)!;
    const userId = r.user ? users.get(String(r.user))?.newId ?? null : null;
    const shiftId = r.shift ? shiftSites.get(String(r.shift))?.newId ?? null : null;
    const createdAt = new Date(Date.parse(`${r.day}T${r.start ?? "12:00"}:00Z`) - 2 * 3600_000);
    const quantity = Number(r.quantity), amount = Number(r.amount), discount = Number(r.discount ?? 0);
    const subAmt = Number(r.subAmt ?? 0), subRate = Number(r.subRate ?? 0);
    const columns = {
      quantity: money(quantity), unitPrice: money(Number(r.price)), amount: money(amount),
      discountAmount: money(discount), discountRate: money(amount > 0 ? (discount / amount) * 100 : 0),
      subsidyId: subAmt > 0 ? subsidyOf(tank.itemId, tank.siteId, r.day) : null,
      subsidyRate: money(subAmt > 0 ? subRate || subAmt / quantity : 0), subsidyAmount: money(subAmt),
    };
    const id = randomUUID(), fuelSaleId = randomUUID(), code = `NT-${r.id}`, by = userId ?? actor.id;
    out.sales.push({
      id, transactionCode: code, itemId: tank.itemId, cuveId, pumpId, nozzleId, clientId, platNumber: r.plate?.trim() || null,
      siteId: tank.siteId, ...columns, shiftId, doneBy: userId, comments: "Credit sale (old system, per-nozzle table)",
      status: "confirmed", confirmedAt: createdAt, createdAt,
    });
    out.fuelSales.push({ id: fuelSaleId, siteId: tank.siteId, nozzleId, pumpId, shiftId, ...columns, note: `Old system credit sale ${code}`,
      createdBy: by, dateOn: new Date(`${r.day}T00:00:00Z`), createdAt });
    out.tank.push({ id: randomUUID(), cuveId, quantity: money(quantity), type: "sold", direction: "OUT", createdBy: by, generalTransactionId: id, saleId: fuelSaleId, createdAt, note: "Old system credit sale" });
    out.map.push([r.id, id]);
    if (r.twin) report.skips.push({ table, oldId: String(r.id), reason: `NOTE carried over, but matches card/voucher sale ${r.twin} (same client, plate, litres, day): maybe recorded twice in the old system` });
  }

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const chunked = async (list: Record<string, unknown>[], write: (data: any[]) => Promise<unknown>) => {
    for (let i = 0; i < list.length; i += 2000) await write(list.slice(i, i + 2000));
  };
  await chunked(out.sales, (data) => tx.generalTransaction.createMany({ data }));
  await chunked(out.fuelSales, (data) => tx.fuelSale.createMany({ data }));
  await chunked(out.tank, (data) => tx.cuveTransaction.createMany({ data }));
  /* eslint-enable @typescript-eslint/no-explicit-any */
  for (let i = 0; i < out.map.length; i += 2000) {
    const part = out.map.slice(i, i + 2000);
    await tx.$executeRawUnsafe(
      `INSERT INTO \`${LEGACY_DB}\`.legacy_id_map (old_table, old_id, new_table, new_id, action) VALUES ${part.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
      ...part.flatMap(([old, id]) => [table, String(old), "GeneralTransaction", id, "created"]));
  }
  report.counts.created += out.sales.length;
  const sum = (k: string) => Math.round(out.sales.reduce((s, r) => s + Number(r[k]), 0));
  report.skips.unshift({ table, oldId: "summary", reason:
    `${out.sales.length} credit sales carried over: ${sum("quantity")} L, ${sum("amount")} RWF, discount ${sum("discountAmount")}, subsidy ${sum("subsidyAmount")}; left out: `
    + [...left].map(([why, t]) => `${t.n} × ${why} (${Math.round(t.amount)} RWF)`).join("; ") });
}
