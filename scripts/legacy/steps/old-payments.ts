/**
 * Phase 9 — money the earlier phases left behind, found on 2026-12-14 when the
 * new day sheets (Feuille de Tour) were set beside the old ones:
 *
 *   sale-payments     how each bay sale was really paid. The old sale row says CASH for
 *                     everything; tbl_pyt says MoMo, BK… per receipt (trans_code).
 *                     LubBaySalePayment rows of the migrated sales are corrected.
 *   bay-services      tbl_provided_services (wheel alignment, tyres, car wash…), a bay sale
 *                     each, paid as it was; CREDIT stays unpaid on the client.
 *   station-takings   tbl_nozzle_trans rows with no client: what a forecourt took that day
 *                     per payment mode → StationTaking. The meters less these, the card and
 *                     the credit sales is the cash the station should have banked.
 *
 * Nothing the app wrote since is touched, and each step can be run again.
 * `pnpm legacy:check` compares all three with the old system, day by day.
 */
import { randomUUID } from "node:crypto";
import { CompanyAccountType } from "../../../prisma/generated/prisma/enums.js";
import { HISTORY_FROM, LEGACY_DB, clean, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";
import { CREDIT } from "./accounts.js";
import { CENTRAL } from "./sites.js";

const D = (day: string) => new Date(`${day}T00:00:00Z`);
const KIGALI = 2 * 3600_000;
/** A Kigali wall-clock text as the instant it was. */
const utc = (at: string | null) => (at ? new Date(Date.parse(`${at.replace(" ", "T")}Z`) - KIGALI) : null);
const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const dec = (c: number) => (c / 100).toFixed(2);
const DAYS = "'%Y-%m-%d'", TIMES = "'%Y-%m-%d %H:%i:%s'";

async function bulkMap(tx: Tx, table: string, newTable: string, rows: Array<[number | string, string]>) {
  for (let i = 0; i < rows.length; i += 2000) {
    const part = rows.slice(i, i + 2000);
    await tx.$executeRawUnsafe(
      `INSERT INTO \`${LEGACY_DB}\`.legacy_id_map (old_table, old_id, new_table, new_id, action) VALUES ${part.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
      ...part.flatMap(([old, id]) => [table, String(old), newTable, id, "created"]));
  }
}
/* eslint-disable @typescript-eslint/no-explicit-any */
async function chunked(list: Record<string, unknown>[], write: (data: any[]) => Promise<unknown>) {
  for (let i = 0; i < list.length; i += 2000) await write(list.slice(i, i + 2000));
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const typeOf = (name: string): CompanyAccountType =>
  /^(visa|tpe)/i.test(name) ? "card" : /momo/i.test(name) ? "mobileMoney" : /transfer|pay$/i.test(name) ? "transfer" : /^cash$/i.test(name) ? "cash" : "bank";

/**
 * Old pay mode → account. The accounts step only carried the modes the main
 * sales table used; one of these rows may need another. It is made switched
 * off: it names old money, and adds nothing to what staff can choose.
 */
async function accountsOf(tx: Tx, ids: IdMap) {
  const actor = await migrationActor(tx);
  const names = new Map((await readOld<{ id: number; name: string }>(tx, "SELECT acc_id id, acc_mode name FROM {old}.tbl_accounts")).map((a) => [String(a.id), a.name.trim()]));
  const known = new Map([...(await ids.all("tbl_accounts"))].map(([old, m]) => [old, m.newId]));
  return {
    names,
    async get(mode: unknown) {
      const old = String(mode ?? "").trim();
      const have = known.get(old);
      if (have) return have;
      const name = names.get(old);
      if (!name) return undefined;
      const made = await tx.companyAccount.create({ data: { code: `OLD-ACC-${old}`, name, type: typeOf(name), status: "inactive", createdAtBy: actor.id }, select: { id: true } });
      await ids.set("tbl_accounts", old, "CompanyAccount", made.id, "created");
      known.set(old, made.id);
      return made.id;
    },
  };
}

/** Each migrated bay sale, paid the way tbl_pyt says. */
export async function migrateSalePayments(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_pyt";
  const accounts = await accountsOf(tx, ids);
  const pyts = new Map<string, Map<string, number>>();
  for (const p of await readOld<{ code: string; mode: string | null; amount: unknown }>(tx, `
    SELECT trans_code code, py_mode mode, SUM(pyt_amt) amount FROM {old}.tbl_pyt WHERE st = 1 AND trans_code > '' GROUP BY trans_code, py_mode ORDER BY trans_code, py_mode`)) {
    const modes = pyts.get(p.code) ?? new Map<string, number>();
    modes.set(String(p.mode ?? ""), cents(p.amount));
    pyts.set(p.code, modes);
  }
  const done = await ids.all("bay_sale_payment");
  const sales = await tx.lubBaySale.findMany({
    where: { note: { startsWith: "Old system " }, saleNo: { startsWith: "BS-" } },
    select: { id: true, saleNo: true, note: true, updatedAt: true, payments: { select: { id: true, amount: true, account: { select: { type: true } } } } },
  });
  const gone: string[] = [], fresh: Record<string, unknown>[] = [], mapped: Array<[string, string]> = [];
  const moved = new Map<string, number>();
  for (const sale of sales) {
    const code = /^Old system (\S+)/.exec(sale.note ?? "")?.[1] ?? "";
    if (done.has(sale.id)) { report.existing(); continue; }
    const modes = pyts.get(code);
    if (!modes) continue; // on credit, or paid by voucher: the sale row already says so
    const cash = sale.payments.filter((p) => p.account.type === "cash");
    const paid = cash.reduce((s, p) => s + cents(p.amount), 0), said = [...modes.values()].reduce((a, b) => a + b, 0);
    if (!cash.length) { report.skip(table, code, `${sale.saleNo}: the sale has no cash payment to correct`); continue; }
    // pyt_amt is a float: a franc of rounding is the same money.
    if (said > paid + 100) { report.skip(table, code, `${sale.saleNo}: KEPT as cash ${dec(paid)}; the payment rows say more, ${dec(said)}`); continue; }
    const rows: Array<[string, number]> = [];
    let unknown = "";
    for (const [mode, amount] of modes) {
      if (amount <= 0) continue;
      const account = await accounts.get(mode);
      if (!account) { unknown = mode || "none"; break; }
      if (account !== CREDIT) rows.push([account, amount]); // put on credit: left unpaid, on the client
    }
    if (unknown) { report.skip(table, code, `${sale.saleNo}: KEPT as cash, pay mode ${unknown} is not an old account`); continue; }
    if (Math.abs(said - paid) <= 100 && rows.length && said === [...rows].reduce((s, r) => s + r[1], 0)) rows[rows.length - 1]![1] += paid - said;
    else if (paid - said > 100) report.skips.push({ table, oldId: code, reason: `NOTE ${sale.saleNo}: ${dec(said)} of ${dec(paid)} was paid; the rest is left unpaid` });
    gone.push(...cash.map((p) => p.id));
    for (const [accountId, amount] of rows) {
      fresh.push({ id: randomUUID(), saleId: sale.id, accountId, amount: dec(amount), reference: null });
      moved.set(accountId, (moved.get(accountId) ?? 0) + amount);
    }
    mapped.push([sale.id, sale.id]);
  }
  for (let i = 0; i < gone.length; i += 2000) await tx.lubBaySalePayment.deleteMany({ where: { id: { in: gone.slice(i, i + 2000) } } });
  await chunked(fresh, (data) => tx.lubBaySalePayment.createMany({ data }));
  await bulkMap(tx, "bay_sale_payment", "LubBaySale", mapped);
  report.counts.created += mapped.length;
  const label = new Map((await tx.companyAccount.findMany({ select: { id: true, name: true } })).map((a) => [a.id, a.name]));
  report.skips.unshift({ table, oldId: "summary", reason: `${mapped.length} bay sales paid as the old payment rows say: ${[...moved].map(([id, c]) => `${label.get(id)} ${dec(c)}`).join(", ")}` });
}

/** Services done at a bay or the car wash: one sale each, `SRV-<old id>`. */
export async function migrateBayServices(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_provided_services";
  const actor = await migrationActor(tx);
  const accounts = await accountsOf(tx, ids);
  const [sites, users, clients, done] = await Promise.all([ids.all("tbl_sites"), ids.all("tbl_users"), ids.all("tbl_clients"), ids.all(table)]);

  // The services themselves: their own Class, switched off — kept for the history, not yet offered for sale.
  const piece = await tx.unit.findFirstOrThrow({ where: { code: "PC" }, select: { id: true } });
  const clazz = await tx.item.findFirst({ where: { parentId: null, name: "SERVICES" }, select: { id: true } })
    ?? await tx.item.create({ data: { name: "SERVICES", isService: true, status: "inactive" }, select: { id: true } });
  const services = new Map<string, { itemId: string; itemUnitId: string }>();
  for (const s of await readOld<{ id: number; name: string }>(tx, "SELECT serv_id id, ser_name name FROM {old}.tbl_service ORDER BY serv_id")) {
    const name = s.name.replace(/\s+/g, " ").trim(); // MIDDLE CLEANING is there twice: one item
    const item = await tx.item.findFirst({ where: { parentId: clazz.id, name }, select: { id: true, itemUnits: { select: { id: true }, take: 1 } } })
      ?? await tx.item.create({
        data: { name, parentId: clazz.id, isService: true, status: "inactive", baseUnitId: piece.id, itemUnits: { create: { unitId: piece.id, factorialValue: 1 } } },
        select: { id: true, itemUnits: { select: { id: true }, take: 1 } },
      });
    services.set(String(s.id), { itemId: item.id, itemUnitId: item.itemUnits[0]!.id });
    if (!(await ids.has("tbl_service", s.id))) await ids.set("tbl_service", s.id, "Item", item.id, "created");
  }

  const rows = await readOld<{ id: number; serv: string; mode: string | null; amount: string | null; day: string; at: string | null; site: string | null; provider: string | null; client: number | null; plate: string | null; published: number | null }>(tx, `
    SELECT pserve_id id, serv_id serv, mode, amount, DATE_FORMAT(due_date, ${DAYS}) day, DATE_FORMAT(done_on, ${TIMES}) at, site_id site, provider, client_id client, Plaque plate, published
    FROM {old}.tbl_provided_services ORDER BY pserve_id`);
  const sales: Record<string, unknown>[] = [], lines: Record<string, unknown>[] = [], payments: Record<string, unknown>[] = [], mapped: Array<[number, string]> = [];
  let older = 0, total = 0, unposted = 0;
  for (const r of rows) {
    if (done.has(String(r.id))) { report.existing(); continue; }
    if (r.day < HISTORY_FROM) { older++; continue; }
    const siteId = sites.get(String(r.site ?? ""))?.newId, service = services.get(String(r.serv)), amount = cents(r.amount);
    if (!siteId) { report.reject(table, r.id, r.site ? `site ${r.site} was not carried over` : `no site on the row (${r.day}, ${r.amount})`); continue; }
    if (siteId === CENTRAL) { report.reject(table, r.id, "recorded at central, which does not sell"); continue; }
    if (!service) { report.reject(table, r.id, `service ${r.serv} is not in the old list`); continue; }
    if (!(amount > 0)) { report.reject(table, r.id, `amount ${r.amount}`); continue; }
    const account = await accounts.get(r.mode);
    if (!account) { report.reject(table, r.id, `pay mode ${r.mode} is not an old account`); continue; }
    const clientId = Number(r.client) > 0 ? clients.get(String(r.client))?.newId ?? null : null;
    const by = (/\d+/.exec(r.provider ?? "")?.[0] && users.get(/\d+/.exec(r.provider!)![0])?.newId) || actor.id;
    const id = randomUUID(), plate = clean(r.plate), createdAt = utc(r.at) ?? D(r.day);
    if (account === CREDIT && !clientId) report.skips.push({ table, oldId: String(r.id), reason: `NOTE on credit with no client (${r.day}, ${r.amount}, ${plate ?? "no plate"}): left unpaid` });
    if (!r.published) unposted++;
    sales.push({ id, saleNo: `SRV-${r.id}`, siteId, saleDate: D(r.day), clientId, customerName: clientId ? null : plate, plate, total: dec(amount), discount: "0.00",
      note: `Old system SRV-${r.id}`, status: "approved", createdBy: by, approvedBy: by, approvedAt: createdAt, createdAt, updatedAt: createdAt });
    lines.push({ id: randomUUID(), saleId: id, itemId: service.itemId, itemUnitId: service.itemUnitId, quantity: "1.00", factor: 1, unitPrice: dec(amount), priceFrom: "site", total: dec(amount), isService: true });
    if (account !== CREDIT) payments.push({ id: randomUUID(), saleId: id, accountId: account, amount: dec(amount), reference: null });
    mapped.push([r.id, id]); total += amount;
  }
  await chunked(sales, (data) => tx.lubBaySale.createMany({ data }));
  await chunked(lines, (data) => tx.lubBaySaleLine.createMany({ data }));
  await chunked(payments, (data) => tx.lubBaySalePayment.createMany({ data }));
  await bulkMap(tx, table, "LubBaySale", mapped);
  report.counts.created += mapped.length;
  report.skips.unshift({ table, oldId: "summary", reason: `${mapped.length} services carried over, ${dec(total)} RWF (${unposted} of the last days were not yet published in the old system); ${older} before ${HISTORY_FROM} left out` });
}

/** A forecourt's takings per payment mode. */
export async function migrateStationTakings(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_nozzle_trans", key = "station_taking";
  const actor = await migrationActor(tx);
  const accounts = await accountsOf(tx, ids);
  const [sites, users, shifts, done] = await Promise.all([ids.all("tbl_sites"), ids.all("tbl_users"), ids.all("tbl_shift_site"), ids.all(key)]);
  const rows = await readOld<{ id: number; site: number; mode: number; amount: unknown; litres: unknown; user: number | null; shift: number | null; day: string; at: string | null; status: number; by: string | null; payer: string | null; bank: string | null; into: number | null; ref: string | null }>(tx, `
    SELECT transId id, site_id site, pay_mode mode, amount, quantity litres, user_id user, shift_id shift, DATE_FORMAT(createdAt, ${DAYS}) day, DATE_FORMAT(updatedAt, ${TIMES}) at,
      status, approveBy \`by\`, clientname payer, bankfrom bank, bankcompany \`into\`, check_refno ref
    FROM {old}.tbl_nozzle_trans WHERE COALESCE(client_id, 0) = 0 AND COALESCE(trans_id, 0) = 0 ORDER BY transId`);
  const out: Record<string, unknown>[] = [], mapped: Array<[number, string]> = [], twins = new Map<string, number>();
  const left = new Map<string, { n: number; amount: number }>();
  const leave = (r: (typeof rows)[0], why: string) => {
    report.skip(table, r.id, why);
    const t = left.get(why) ?? { n: 0, amount: 0 };
    left.set(why, { n: t.n + 1, amount: t.amount + cents(r.amount) });
  };
  for (const r of rows) {
    if (done.has(String(r.id))) { report.existing(); continue; }
    const name = accounts.names.get(String(r.mode)) ?? "", amount = cents(r.amount);
    if (/testpump/i.test(name)) { leave(r, "TestPump Return: fuel put back in the tank, not money"); continue; }
    if (/^cash$/i.test(name)) { leave(r, "cash: the cash report says what was banked"); continue; }
    if (!(amount > 0)) { leave(r, "no amount"); continue; }
    if (r.day < HISTORY_FROM) { leave(r, `before ${HISTORY_FROM}`); continue; }
    const siteId = sites.get(String(r.site))?.newId;
    if (!siteId) { report.reject(table, r.id, `site ${r.site} was not carried over`); continue; }
    if (siteId === CENTRAL) { leave(r, "recorded at central, which is not a station"); continue; }
    const accountId = await accounts.get(r.mode);
    if (!accountId || accountId === CREDIT) { report.reject(table, r.id, `pay mode ${r.mode} with no client`); continue; }
    const user = (v: unknown) => (Number(v) > 0 ? users.get(String(v))?.newId : undefined);
    const at = utc(r.at), ok = r.status === 1, into = r.into ? accounts.names.get(String(r.into)) : null;
    const twin = `${r.site}|${r.day}|${r.mode}|${r.shift}|${amount}|${clean(r.ref) ?? ""}`;
    if (twins.has(twin)) report.skips.push({ table, oldId: String(r.id), reason: `NOTE carried over, but the same site, day, shift, mode and amount as ${twins.get(twin)}: maybe typed twice` });
    else twins.set(twin, r.id);
    const id = randomUUID(), recordedBy = user(r.user) ?? user(r.by) ?? actor.id;
    out.push({
      id, siteId, dateOn: D(r.day), shiftId: r.shift ? shifts.get(String(r.shift))?.newId ?? null : null, accountId, amount: dec(amount),
      payerName: clean(r.payer), payerBank: clean(r.bank), reference: clean(r.ref),
      note: [`Old system NT-${r.id}`, into ? `received in ${into}` : ""].filter(Boolean).join("; "),
      status: ok ? "approved" : "pending", decidedBy: ok ? user(r.by) ?? actor.id : null, decidedAt: ok ? at : null, recordedBy, createdAt: at ?? D(r.day),
    });
    mapped.push([r.id, id]);
  }
  await chunked(out, (data) => tx.stationTaking.createMany({ data }));
  await bulkMap(tx, key, "StationTaking", mapped);
  report.counts.created += mapped.length;
  const sum = out.reduce((s, r) => s + cents(r.amount), 0);
  report.skips.unshift({ table, oldId: "summary", reason: `${mapped.length} takings carried over, ${dec(sum)} RWF; left out: ${[...left].map(([why, t]) => `${t.n} × ${why} (${dec(t.amount)})`).join("; ")}` });
}
