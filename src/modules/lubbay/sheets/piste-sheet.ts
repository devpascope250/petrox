import type { PrismaClient } from "../../../../prisma/generated/prisma/client.js";
import type { AuthUser } from "../../../shared/auth/context-user.js";
import { KIGALI, PAGE, PISTE_STYLE, Sheet, fixed, frw, whole, type SheetCell } from "./sheet-pdf.js";
import { DAY, accountLabel, baySales, dayCash, dayExpenses, dayStock, familyOf, monthStart, personName, productGroups, round, sheetSite, stockTable } from "./sheet-data.js";

type Fuel = "ESSENCE" | "DIESEL" | "KEROSENE";
const FUELS: Fuel[] = ["ESSENCE", "DIESEL", "KEROSENE"];
/** The column a product is read in, from its name or the Item it sits under. */
/** The note on the migration's book entries that set each tank to its last old dip (scripts/legacy/steps/tanks.ts). */
export const OPENING_LEVEL = "Opening level: last old dip";

export const fuelOf = (item: { name: string; itemClass?: { name: string } | null }): Fuel => {
  const name = `${item.name} ${item.itemClass?.name ?? ""}`;
  return /\b(ago|diesel|gas ?oil)\b/i.test(name) ? "DIESEL" : /\b(kero\w*|jet\w*|ik)\b/i.test(name) ? "KEROSENE" : "ESSENCE";
};
/** The order the old sheet listed the payment modes in; any other comes after. */
const MODES = [/^momo$/i, /ch(e|è)(que|ck)/i, /transfer/i, /^visa equity/i, /^visa bk/i, /^visa/i];
export const modeRank = (name: string) => { const i = MODES.findIndex((m) => m.test(name)); return i < 0 ? MODES.length : i; };
const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
const minutes = (t: Date) => t.getUTCHours() * 60 + t.getUTCMinutes();

/**
 * The sales day (Kigali) a sale belongs to. A night shift's sales after
 * midnight belong to the evening it started, up to halfway through the time
 * the shift is off — attendants hand over late.
 */
export function salesDayOf(createdAt: Date, shift: { startAt: Date; endAt: Date } | null | undefined) {
  const local = new Date(createdAt.getTime() + KIGALI);
  const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  if (!shift) return day;
  const start = minutes(shift.startAt), end = minutes(shift.endAt);
  return end < start && minutes(local) < (start + end) / 2 ? new Date(day.getTime() - DAY) : day;
}

/** `Prepay` as the old sheet said it. */
const cardLabel = (name: string | undefined) => (!name ? "No Card" : /^pre.?pa(y|id)$/i.test(name) ? "Pre-Paid" : /^post.?pa(y|id)$/i.test(name) ? "Post-Paid" : name);
const isLoyalty = (name: string | undefined) => /^loyal/i.test(name ?? "");

/** Everything on one forecourt's Feuille de Tour. */
export async function pisteSheetData(db: PrismaClient, query: { date: Date; siteId?: string }, actor: AuthUser) {
  const site = await sheetSite(db, actor, query.siteId);
  const { date } = query, from = monthStart(date), next = new Date(date.getTime() + DAY);
  const local = (day: Date) => new Date(day.getTime() - KIGALI);
  const fuelItem = { select: { name: true, itemClass: { select: { name: true } } } } as const;
  const [indexes, before, cuves, dips, receptions, sold, shop, takings, expenses, cash, catalogue, tests] = await Promise.all([
    db.pumpIndex.findMany({
      where: { siteId: site.id, dateOn: date },
      select: {
        startIndex: true, endIndex: true, sellingPrice: true, confirmedBy: true, item: fuelItem, pump: { select: { name: true } },
        nozzle: { select: { id: true, name: true } }, attendant: { select: { id: true, firstName: true, lastName: true } },
      },
    }),
    db.pumpIndex.findMany({
      where: { siteId: site.id, dateOn: { gte: from, lt: date } },
      select: { startIndex: true, endIndex: true, dateOn: true, attendantId: true, item: fuelItem, nozzle: { select: { cuveId: true } } },
    }),
    db.tblCuve.findMany({ where: { siteId: site.id }, select: { id: true, name: true, status: true, item: fuelItem, nozzles: { select: { id: true } } } }),
    db.tankDip.findMany({ where: { cuve: { siteId: site.id }, day: { gte: new Date(from.getTime() - 7 * DAY), lte: date } }, select: { cuveId: true, day: true, level: true }, orderBy: [{ day: "asc" }, { createdAt: "asc" }] }),
    // Fuel put in or moved out other than by a sale. A reception counts on the
    // day the fuel arrived (deliveredOn), however late it was typed; the
    // migration's "Opening level" entries only set the books to the last old
    // dip and are no fuel moving, so they never show here.
    db.cuveTransaction.findMany({
      where: {
        cuve: { siteId: site.id }, type: { in: ["received", "adjusted"] },
        NOT: { note: { startsWith: OPENING_LEVEL } },
        OR: [
          { orderReception: { deliveredOn: { gte: from, lte: date } } },
          { orderReception: { is: null }, createdAt: { gte: local(from), lt: local(next) } },
          { orderReception: { deliveredOn: null }, createdAt: { gte: local(from), lt: local(next) } },
        ],
      },
      select: { cuveId: true, quantity: true, type: true, direction: true, createdAt: true, orderReception: { select: { deliveredOn: true } } },
    }),
    // Read past midnight: the night shift's last sales come in the next morning.
    db.generalTransaction.findMany({
      where: { siteId: site.id, status: "confirmed", createdAt: { gte: local(date), lt: new Date(local(next).getTime() + DAY / 2 + 2 * 3600_000) } },
      select: {
        quantity: true, amount: true, discountAmount: true, createdAt: true, client: { select: { id: true, name: true } },
        cardCopy: { select: { card: { select: { cardType: { select: { name: true } } } } } },
        shift: { select: { shift: { select: { startAt: true, endAt: true } } } },
        generalTransactionPayments: { select: { amount: true, reference: true, account: { select: { name: true, type: true } } } },
      },
      orderBy: { createdAt: "asc" },
    }),
    baySales(db, { siteId: site.id, saleDate: date }),
    // What was taken per payment mode, for fuel with no sale of its own.
    db.stationTaking.findMany({
      where: { siteId: site.id, dateOn: date, status: { not: "rejected" } },
      select: { amount: true, payerName: true, payerBank: true, reference: true, account: { select: { name: true, type: true } } }, orderBy: { createdAt: "asc" },
    }),
    dayExpenses(db, site.id, date), dayCash(db, site.id, date), productGroups(db),
    // Pump tests not rejected, this month to the day: poured back into the tank, so neither sold nor owed.
    db.pumpTest.findMany({
      where: { siteId: site.id, status: { not: "rejected" }, dateOn: { gte: from, lte: date } },
      select: { testNo: true, dateOn: true, litres: true, amount: true, attendantId: true, nozzleId: true, nozzle: { select: { name: true } } },
    }),
  ]);
  const litres = (r: { startIndex: unknown; endIndex: unknown }) => Number(r.endIndex) - Number(r.startIndex);
  const key = (d: Date) => d.toISOString().slice(0, 10);

  // ── Pump indexes, nozzle by nozzle ──
  const nozzles = new Map<string, { fuel: Fuel; pump: string; nozzle: string; start: number; end: number; litres: number }>();
  const fuels = new Map(FUELS.map((f) => [f, { before: 0, day: 0, amount: 0, price: 0 }]));
  const attendants = new Map<string, { name: string; before: number; day: number; amount: number }>();
  for (const r of indexes) {
    const fuel = fuelOf(r.item), l = litres(r), start = Number(r.startIndex), end = Number(r.endIndex), price = Number(r.sellingPrice);
    const n = nozzles.get(r.nozzle.id) ?? { fuel, pump: r.pump.name, nozzle: r.nozzle.name, start, end, litres: 0 };
    n.start = Math.min(n.start, start); n.end = Math.max(n.end, end); n.litres += l; nozzles.set(r.nozzle.id, n);
    const f = fuels.get(fuel)!; f.day += l; f.amount += l * price; f.price = price || f.price;
    const a = attendants.get(r.attendant.id) ?? { name: personName(r.attendant), before: 0, day: 0, amount: 0 };
    a.day += l; a.amount += l * price; attendants.set(r.attendant.id, a);
  }
  for (const r of before) {
    fuels.get(fuelOf(r.item))!.before += litres(r);
    const a = attendants.get(r.attendantId); if (a) a.before += litres(r);
  }

  // ── Tanks: the dip before, what came in, what the pumps took, the dip after ──
  const pumped = new Map<string, number>(); // cuve|day → litres
  const add = (map: Map<string, number>, k: string, n: number) => map.set(k, (map.get(k) ?? 0) + n);
  for (const r of before) add(pumped, `${r.nozzle.cuveId}|${key(r.dateOn)}`, litres(r));
  const cuveOf = new Map(cuves.flatMap((c) => c.nozzles.map((n) => [n.id, c.id] as const)));
  for (const r of indexes) add(pumped, `${cuveOf.get(r.nozzle.id)}|${key(date)}`, litres(r));
  // A test went back into the tank: the pumps took that much less.
  for (const t of tests) add(pumped, `${cuveOf.get(t.nozzleId)}|${key(t.dateOn)}`, -Number(t.litres));
  const testsToday = tests.filter((t) => key(t.dateOn) === key(date));
  for (const t of testsToday) {
    const a = t.attendantId ? attendants.get(t.attendantId) : undefined;
    if (a) a.amount -= Number(t.amount);
  }
  const inward = new Map<string, number>(), outward = new Map<string, number>();
  for (const t of receptions) {
    const day = t.orderReception?.deliveredOn ?? new Date(t.createdAt.getTime() + KIGALI);
    add(t.direction === "IN" ? inward : outward, `${t.cuveId}|${key(day)}`, Number(t.quantity));
  }
  const level = new Map(dips.map((d) => [`${d.cuveId}|${key(d.day)}`, Number(d.level)])); // the day's last dip
  const tankDay = (cuveId: string, day: Date) => {
    const opening = dips.findLast((d) => d.cuveId === cuveId && d.day < day);
    const k = `${cuveId}|${key(day)}`, start = opening ? Number(opening.level) : null, end = level.get(k) ?? null;
    const received = inward.get(k) ?? 0, sales = pumped.get(k) ?? 0, moved = outward.get(k) ?? 0;
    const expected = start === null ? null : start + received - sales - moved;
    return { start, received, sales, moved, expected, end, gain: expected === null || end === null ? null : end - expected };
  };
  const tanks = cuves.filter((c) => c.status === "active" || pumped.has(`${c.id}|${key(date)}`))
    .map((c) => {
      let carried = 0;
      for (let d = from; d < date; d = new Date(d.getTime() + DAY)) carried += tankDay(c.id, d).gain ?? 0;
      return { fuel: fuelOf(c.item), name: c.name, product: c.item.name, carried, ...tankDay(c.id, date) };
    })
    .sort((a, b) => FUELS.indexOf(a.fuel) - FUELS.indexOf(b.fuel) || natural(a.name, b.name));

  // ── How it was paid ──
  const today = sold.filter((t) => key(salesDayOf(t.createdAt, t.shift?.shift)) === key(date));
  const electronic = new Map<string, { fuel: number; shop: number; momo: boolean }>();
  const pay = (account: { name: string; type: string }, where: "fuel" | "shop", amount: number) => {
    const name = accountLabel(account), row = electronic.get(name) ?? { fuel: 0, shop: 0, momo: account.type === "mobileMoney" };
    row[where] += amount; electronic.set(name, row);
  };
  const credits = new Map<string, { name: string; card: string; amount: number }>();
  const cheques = new Map<string, { name: string; amount: number }>();
  const isCheque = (account: { name: string }) => /ch(e|è)(que|ck)/i.test(account.name);
  // One line per payer, named with the first bank it paid from.
  const cheque = (payer: string, bank: string | null, amount: number) => {
    const row = cheques.get(payer) ?? { name: [payer, bank].filter(Boolean).join(" "), amount: 0 };
    row.amount += amount; cheques.set(payer, row);
  };
  const remises = { litres: 0, amount: 0, rows: new Map<string, { litres: number; amount: number }>() };
  const owes = (id: string, name: string, card: string, amount: number) => {
    const row = credits.get(`${id}|${card}`) ?? { name, card, amount: 0 };
    row.amount += amount; credits.set(`${id}|${card}`, row);
  };
  for (const t of today) {
    const type = t.cardCopy?.card.cardType?.name;
    // A client's own card is an account with us, not money taken at the station.
    const taken = t.generalTransactionPayments.filter((p) => !(p.account.type === "card" && t.cardCopy));
    for (const p of taken) {
      if (p.account.type === "cash") continue;
      pay(p.account, "fuel", Number(p.amount));
      if (isCheque(p.account)) cheque(t.client?.name ?? p.reference ?? "—", null, Number(p.amount));
    }
    const left = round(Number(t.amount) - taken.reduce((s, p) => s + Number(p.amount), 0));
    if (t.client && left > 0 && !isLoyalty(type)) owes(t.client.id, t.client.name ?? "—", cardLabel(type), left);
    // Given at the pump on a sale paid there; a card client's discount comes off the invoice instead.
    if (!t.cardCopy && !left && Number(t.discountAmount) > 0) {
      const who = t.client?.name ?? "—", row = remises.rows.get(who) ?? { litres: 0, amount: 0 };
      row.litres += Number(t.quantity); row.amount += Number(t.discountAmount); remises.rows.set(who, row);
      remises.litres += Number(t.quantity); remises.amount += Number(t.discountAmount);
    }
  }
  for (const t of takings) {
    if (t.account.type === "cash") continue;
    pay(t.account, "fuel", Number(t.amount));
    if (isCheque(t.account)) cheque(t.payerName ?? t.reference ?? "—", t.payerBank, Number(t.amount));
  }
  let lubes = 0, gas = 0;
  for (const s of shop) {
    for (const l of s.lines) if (familyOf(l.path[0]) === "gas") gas += l.amount; else lubes += l.amount;
    for (const p of s.payments) if (p.account.type !== "cash") pay(p.account, "shop", p.amount);
    if (s.credit > 0) owes(s.client?.id ?? s.buyer, s.buyer, "No Card", s.credit);
  }

  const sum = (values: number[]) => round(values.reduce((a, b) => a + b, 0));
  const fuelDay = FUELS.map((f) => ({ fuel: f, ...fuels.get(f)!, day: round(fuels.get(f)!.day), amount: round(fuels.get(f)!.amount) }));
  const total = round(sum(fuelDay.map((f) => f.amount)) + lubes + gas);
  const paid = [...electronic].map(([name, row]) => ({ name, ...row, total: round(row.fuel + row.shop) }))
    .sort((a, b) => modeRank(a.name) - modeRank(b.name) || natural(a.name, b.name));
  const totalElectronic = sum(paid.map((p) => p.total));
  const momo = sum(paid.filter((p) => p.momo).map((p) => p.total)), momoFee = round(momo * 0.005);
  const spent = [
    ...expenses.map((e) => ({ name: e.item.name, note: e.description ?? "", amount: Number(e.amount) })),
    // Counted by the meter, never sold: off what the station banks.
    ...testsToday.map((t) => ({ name: "Test pompe", note: `${t.testNo} · ${t.nozzle.name} · ${fixed(Number(t.litres))} L`, amount: Number(t.amount) })),
  ];
  const totalSpent = round(momoFee + sum(spent.map((e) => e.amount)));
  const totalCredit = sum([...credits.values()].map((c) => c.amount));
  const deduction = round(totalCredit + totalSpent + remises.amount);
  const toBank = round(total - totalElectronic - deduction);
  const stock = await dayStock(db, actor, site.id, date, shop);
  return {
    site, date, fuels: fuelDay, tanks, total, lubes: round(lubes), gas: round(gas),
    nozzles: [...nozzles.values()].sort((a, b) => FUELS.indexOf(a.fuel) - FUELS.indexOf(b.fuel) || natural(a.pump, b.pump) || natural(a.nozzle, b.nozzle)),
    paid, totalElectronic, momo, momoFee, spent, totalSpent, // Cards first, as the old sheet listed them.
    credits: [...credits.values()].sort((a, b) => Number(a.card === "No Card") - Number(b.card === "No Card")), totalCredit,
    cheques: [...cheques.values()].map((c) => [c.name, c.amount] as [string, number]), remises: { ...remises, rows: [...remises.rows] }, deduction, toBank, cash, gapToBank: round(cash.approved - toBank),
    attendants: [...attendants.values()].sort((a, b) => natural(a.name, b.name)), catalogue, stock,
    /** Every index confirmed and the day's cash approved; until then each page says it is not. */
    validated: indexes.length > 0 && indexes.every((r) => r.confirmedBy) && cash.settled,
  };
}
export type PisteSheetData = Awaited<ReturnType<typeof pisteSheetData>>;

const B = (t: string): SheetCell => ({ t, bold: true });
const L = (t: string): SheetCell => ({ t, bold: true, fill: true });
const V = (t: string): SheetCell => ({ t });
const one = (rows: SheetCell[][]) => rows.map((row) => [row]);
const litre = (n: number) => `${fixed(n)} L`;
const GAP = 8.175;

/** Feuille de Tour – Piste, as the old system printed it. */
export function renderPisteSheet(d: PisteSheetData) {
  const s = new Sheet(PISTE_STYLE, "Stock Bay Report", (sheet) => {
    if (d.validated) return;
    sheet.doc.save().translate(33.57, 357.26).rotate(-45).fillOpacity(0.6);
    sheet.text("NOT YET VALIDATED", 0, 0, { bold: true, size: 22.5, color: "#ff0000" });
    sheet.doc.restore();
  });
  const iso = d.date.toISOString().slice(0, 10);
  const middle = (PAGE.left + PAGE.right) / 2;
  const [pms, ago, kero] = d.fuels as [typeof d.fuels[0], typeof d.fuels[0], typeof d.fuels[0]];

  // ── Page 1: the indexes ──
  s.text("IKWIM ENERGIES LTD", PAGE.left, 41.144, { bold: true });
  s.text(`LOCATION: PSS ${d.site.name}`, PAGE.left, 50.054, { bold: true });
  s.text(`SALES REPORT ON ${iso}`, PAGE.right, 58.964, { bold: true, align: "right" });
  s.doc.rect(34.391, 64.84, 526.498, 0.75).fill("#000000");
  let y = s.table(70.115, [34.391, 92.534, 192.436, 273.286, 349.262, 417.005, 490.007, 560.889], [
    ...d.nozzles.map((n): SheetCell[][] => {
      const at = (f: Fuel) => (n.fuel === f ? fixed(n.litres) : f === "KEROSENE" ? "" : "-");
      return [
        [{ t: n.fuel, rowSpan: 2 }, { t: `${n.pump}- ${n.nozzle}`, rowSpan: 2 }, V("Ending Index"), V(fixed(n.end)), ...FUELS.map((f) => ({ t: at(f), rowSpan: 2 }))],
        [V("Starting Index"), V(fixed(n.start))],
      ];
    }),
    [[{ t: "OBSERVATIONS", span: 2 }, { t: "Total QUANTITE- LITTRES(A)", span: 2 }, V(fixed(pms.day)), V(fixed(ago.day)), V(kero.day ? fixed(kero.day) : "")]],
    [[{ t: "TOTAL QUANTITE VENDUES", span: 2 }, { t: "", span: 2 }, ...d.fuels.map((f) => V(fixed(f.day)))]],
    [[{ t: "PRIX UNITAIRE", span: 2 }, { t: "", span: 2 }, ...d.fuels.map((f) => V(fixed(f.price)))]],
    [[{ t: "TOTAL VENTE", span: 2 }, V(""), V(""), ...d.fuels.map((f) => V(fixed(f.amount)))]],
  ], [
    [{ ...L("CUVE N"), sup: "o", rowSpan: 2 }, { ...L("POMPE N"), sup: "o", rowSpan: 2 }, { ...L("LECTURE DES INDEX"), span: 2, rowSpan: 2 }, { ...L("DIFFERENCE FES INDEX EN LITRES"), span: 3 }],
    [L("ESSENCE"), L("GASOIL"), L("KEROSENE")],
  ]);

  // ── The tanks ──
  s.text("ETAT DE STOCK DE CUVE (En Littres)", 41.516, y + 8.2, { bold: true });
  const n2 = (n: number | null) => (n === null ? "-" : fixed(n));
  const filled = FUELS.filter((f) => d.tanks.some((t) => t.fuel === f));
  let no = 0;
  const tankRows = filled.flatMap((f): SheetCell[][][] => [
    [[{ ...L(f), span: 10 }]],
    ...d.tanks.filter((t) => t.fuel === f).map((t) => [[
      `${++no}. ${t.product} - ${t.name}`, n2(t.start), fixed(t.received), fixed(t.sales), fixed(t.moved), n2(t.expected), n2(t.end),
      n2(t.gain), fixed(t.carried), n2(t.gain === null ? null : t.gain + t.carried),
    ].map(V)]),
  ]);
  const tankHeight = 43.3 + tankRows.length * 18.6;
  if (y + 12 + tankHeight > 797) { s.page(); y = PAGE.top; } else y += 12;
  s.table(y, [34.391, 73.526, 125.16, 180.385, 227.553, 289.72, 366.399, 410.4, 453.467, 514.458, 560.889], tankRows, [
    [{ t: "", fill: true, span: 7 }, { ...L("PERTES/GAINS"), span: 3 }],
    ["CUVE ID", "JAUGE DEBUT(X)", "RECEPTION (Y)", "VENTES(A)", "TRANSFERT(B)", "STOCK THÉORIQUE (Z=X+Y-A-B)", "JAUGE\nFIN (Q)", "CE TOUR (W=Q-Z)", "CUM REC (P= SOLDE(T-1))", "SOLDE (R=W+P)"].map(L),
  ]);

  // ── The money ──
  s.page();
  y = s.table(35.891, [37.391, 297.64, 557.889], one([
    [{ ...L(`RESUME DES VENTES (EN FRW ) ${iso}`), span: 2 }],
    [{ ...L("PRODUCTS"), span: 2 }],
    [L("ESSENCE"), V(frw(pms.amount))],
    [L("GASOIL"), V(frw(ago.amount))],
    ...(kero.amount ? [[L("KEROSENE"), V(frw(kero.amount))]] : []),
    [V("LUBRIFIANTS"), V(`${whole(d.lubes)} FRW`)],
    [V("GAS-REFILING"), V(`${whole(d.gas)} FRW`)],
    [L("TOTAL VENTES"), B(frw(d.total))],
  ]));
  const columns = y + 9.675;
  const left = s.table(columns, [40.391, 110.511, 163.057, 221.558, 299.265], one([
    [{ ...L("Electronic Payment"), span: 4 }],
    [L(""), L("Fuel"), L("Lubes&Gas"), L("TOTAL")],
    ...d.paid.map((p) => [L(p.name), V(whole(p.fuel)), V(whole(p.shop)), V(`${whole(p.total)} FRW`)]),
    [{ ...L("TOTAL Electronic"), span: 3 }, B(`${whole(d.totalElectronic)} FRW`)],
  ]));
  const cumul = (f: { before: number; day: number }) => [litre(f.before), litre(f.day), litre(f.before + f.day)];
  const all = { before: d.fuels.reduce((a, f) => a + f.before, 0), day: d.fuels.reduce((a, f) => a + f.day, 0) };
  let right = s.table(columns, [305.989, 368.284, 433.267, 498.268, 554.889], one([
    [{ ...L("CUMUL DES VENTES"), span: 4 }],
    ["PRODUCTS", "CUMUL(J-1)", "VETE-JOUR", "CUMUL"].map(L),
    [L("ESSENCE"), ...cumul(pms).map(V)],
    [L("DIESEL"), ...cumul(ago).map(V)],
    ...(kero.day || kero.before ? [[L("KEROSENE"), ...cumul(kero).map(V)]] : []),
    [L("Total"), ...cumul(all).map(B)],
  ]));
  right = s.table(right + GAP, [305.989, 461.703, 554.889], one([
    [{ ...L("Deposit Analysis Summary"), span: 2 }],
    [L("VENTE TOTAL"), V(frw(d.total))],
    [L("TOTAL Electronic"), V(`${whole(d.totalElectronic)} FRW`)],
    [L("DEDUCTION SUR VENTES"), V(frw(d.deduction))],
    [L("CASH A VERSER"), V(frw(d.toBank))],
    [L("MONTANT TOTAL A VERSER"), V(frw(d.toBank))],
    [L("CASH VERSE waiting Approval"), V(frw(d.cash.waiting))],
    [L("CASH VERSE"), V(frw(d.cash.approved))],
    [L("ECART (F-D)"), V(frw(d.gapToBank))],
  ]));

  // ── What comes off the sales ──
  let top = Math.max(left, right) + 9.4;
  if (top > 700) { s.page(); top = 40; }
  s.doc.lineWidth(0.75).strokeColor("#000000").roundedRect(37.391, top, 522, 17.2, 8.6).stroke();
  s.text(`DEDUCTION SUR VENTES(B): ${fixed(d.deduction)}`, 298.4, top + 10.36, { bold: true, align: "center" });
  const lists = top + 26.4;
  const firstPage = s.doc.bufferedPageRange().count;
  let low = s.table(lists, [40.391, 204.668, 259.268, 334.3], one([
    [{ ...L("VENTES A CREDIT - CLIENTS"), span: 3 }],
    [L("NOM DU CLIENT"), L("CARD TYPE"), L("MONTANT")],
    ...d.credits.map((c) => [V(c.name), V(c.card), V(`${whole(c.amount)} FRW`)]),
    [{ ...L("Total"), span: 2 }, B(frw(d.totalCredit))],
  ]));
  const after = s.doc.bufferedPageRange().count;
  // The right-hand lists start beside the clients, on the page those start on.
  s.doc.switchToPage(firstPage - 1);
  let side = s.table(lists, [340.582, 475.1, 511.889], one([
    [L("VENTES A CREDIT - CHEQUE"), L(whole(d.cheques.reduce((a, [, n]) => a + n, 0)))],
    ...d.cheques.map(([name, n]) => [L(name), V(whole(n))]),
  ]));
  side = s.table(side + GAP, [340.582, 436.935, 464.525, 511.889], one([
    [L("REMISES AUX CLIENTS"), L("-"), L("-")],
    ["BENEFICIARE", "Littes", "MONTANT"].map(L),
    ...d.remises.rows.map(([name, r]) => [V(name), V(litre(r.litres)), V(frw(r.amount))]),
    [L("TOTAL"), B(litre(d.remises.litres)), B(frw(d.remises.amount))],
  ]));
  side = s.table(side + 15.6, [340.582, 434.708, 499.802, 554.889], one([
    ["Expense Name", "Description", "Total Amount"].map(V),
    [V("Momo charges (0.5%)"), V(frw(d.momo)), V(frw(d.momoFee))],
    ...d.spent.map((e) => [L(e.name), { ...L(e.note), size: 6 }, L(fixed(e.amount))]),
    [L("Total"), { ...L(frw(d.totalSpent)), span: 2 }],
  ]));
  const pages = s.doc.bufferedPageRange().count;
  s.doc.switchToPage(pages - 1);
  if (pages > after) low = side; else if (after === firstPage) low = Math.max(low, side);

  // ── Who sold it ──
  const sold = d.attendants.reduce((a, r) => ({ before: a.before + r.before, day: a.day + r.day, amount: a.amount + r.amount }), { before: 0, day: 0, amount: 0 });
  if (low + 60 > 797) { s.page(); low = PAGE.top - 9.75; }
  s.table(low + 9.75, [37.391, 187.247, 261.434, 334.333, 401.772, 508.814, 557.889], one([
    [L("SOLD QUANTITY"), { ...L("-"), span: 5 }],
    ["RESPONSABLE", "CUMUL(J-1)", "VETE-JOUR", "CUMUL", "MOMANT", "%"].map(V),
    ...d.attendants.map((a) => [V(a.name), ...cumul(a).map(V), V(frw(a.amount)), V(`${fixed(sold.amount ? (a.amount / sold.amount) * 100 : 0)} %`)]),
    [L("Total"), ...cumul(sold).map(B), B(frw(sold.amount)), B("100 %")],
  ]));

  // ── The shop's stock ──
  const groups = (family: string) => d.catalogue.filter((c) => c.family === family).flatMap((c) => c.groups);
  const title = (sheet: Sheet, text: string) => { sheet.text(text, middle, 39.956, { bold: true, align: "center" }); return 49.2; };
  s.page();
  stockTable(s, {
    top: title(s, `Lubricants Inventory Report on ${iso}`), x: [37.391, 106.182, 156.572, 212.08, 283.42, 339.76, 390.069, 425.492, 465.195, 499.751, 524.889, 557.889],
    groups: groups("lubes"), rows: d.stock.filter((r) => r.family === "lubes"), decimals: 1, amount: "0.0",
    onBreak: (sheet) => title(sheet, `Lubricants Inventory Report (Continued) on ${iso}`),
  });
  const narrow = [37.391, 102.433, 153.871, 209.378, 280.718, 337.058, 388.13, 424.16, 464.494, 499.382, 524.889, 557.889];
  const spares = d.stock.filter((r) => r.family === "spares");
  if (spares.length) {
    s.page();
    stockTable(s, { top: title(s, `Spare Parts Stock Information on ${iso}`), x: narrow, groups: [], rows: spares, decimals: 1, amount: "0" });
  }
  s.page();
  let end = stockTable(s, { top: title(s, `Gas Stock Information on ${iso}`), x: narrow, groups: groups("gas"), rows: d.stock.filter((r) => r.family === "gas"), decimals: 1, amount: "0" });

  // ── Signatures ──
  if (end + 80 > 797) { s.page(); end = PAGE.top; }
  const box = end + 38.2;
  s.doc.lineWidth(0.75).strokeColor("#000000").rect(37.391, box, 520.498, 35.6).stroke();
  const sign = (x: number, role: string, name: string) => [role, `Name: ${name}`, "Signiture: Se'"].forEach((t, i) => s.text(t, x, box + 12.3 + i * 7.425));
  s.line(210.89, box, 210.89, box + 35.6); s.line(384.39, box, 384.39, box + 35.6);
  sign(43.766, "Done By", d.cash.reporter ?? "");
  sign(217.265, "Verified By", "____________");
  sign(390.765, "Approved By", d.validated ? d.cash.approver ?? "" : "");
  return s.finish();
}
