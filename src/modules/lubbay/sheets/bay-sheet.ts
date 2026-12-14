import type { PrismaClient } from "../../../../prisma/generated/prisma/client.js";
import type { AuthUser } from "../../../shared/auth/context-user.js";
import { BAY_STYLE, KIGALI, PAGE, Sheet, fixed, frw, whole, type SheetCell } from "./sheet-pdf.js";
import { baySales, dayCash, dayExpenses, dayStock, groupOf, familyOf, monthStart, productGroups, round, sheetSite, stockTable } from "./sheet-data.js";

/** The services a bay's sheet always lists, sold or not. */
const SERVICES = ["Weal algnment", "HEADLIGHT ADJUSTMENT", "MONTAGE PNEUS", "TIRE REPARATION", "CAR Repair"];

/** `2026 December 1st`, as the sheet dates itself. */
export function sheetDay(date: Date) {
  const d = date.getUTCDate();
  const suffix = d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th";
  return `${date.getUTCFullYear()} ${date.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" })} ${d}${suffix}`;
}

/** Everything on one bay's Feuille de Tour. */
export async function baySheetData(db: PrismaClient, query: { date: Date; siteId?: string }, actor: AuthUser) {
  const site = await sheetSite(db, actor, query.siteId);
  const [sales, month, expenses, cash, catalogue, services] = await Promise.all([
    baySales(db, { siteId: site.id, saleDate: query.date }),
    baySales(db, { siteId: site.id, saleDate: { gte: monthStart(query.date), lt: query.date } }),
    dayExpenses(db, site.id, query.date),
    dayCash(db, site.id, query.date),
    productGroups(db),
    db.item.findMany({ where: { isService: true, items: { none: {} } }, select: { name: true }, orderBy: { createdAt: "asc" } }),
  ]);
  const stock = await dayStock(db, actor, site.id, query.date, sales);
  const lines = sales.flatMap((s) => s.lines);

  // Lubricants in one line, then each group of spares and gas, then the services.
  const sold = new Map<string, number>([["LUBRIFIANTS", 0]]);
  for (const family of ["spares", "gas"]) for (const c of catalogue) if (c.family === family) for (const g of c.groups) sold.set(g, 0);
  const served = new Map<string, number>();
  for (const name of [...SERVICES, ...services.map((s) => s.name)]) if (![...served.keys()].some((k) => k.toLowerCase() === name.toLowerCase())) served.set(name, 0);
  for (const line of lines) {
    if (line.isService) {
      const key = [...served.keys()].find((k) => k.toLowerCase() === line.name.toLowerCase()) ?? line.name;
      served.set(key, (served.get(key) ?? 0) + line.amount);
    } else {
      const key = familyOf(line.path[0]) === "lubes" ? "LUBRIFIANTS" : groupOf(line.path);
      sold.set(key, (sold.get(key) ?? 0) + line.amount);
    }
  }
  const litres = (rows: typeof sales) => round(rows.flatMap((s) => s.lines).filter((l) => !l.isService && familyOf(l.path[0]) === "lubes").reduce((s, l) => s + l.quantity, 0));

  const electronic = new Map<string, number>();
  for (const p of sales.flatMap((s) => s.payments)) if (p.account.type !== "cash") electronic.set(p.account.name, (electronic.get(p.account.name) ?? 0) + p.amount);
  const credits = new Map<string, number>();
  for (const s of sales) if (s.credit > 0) credits.set(s.buyer, (credits.get(s.buyer) ?? 0) + s.credit);
  const spent = new Map<string, number>();
  for (const e of expenses) spent.set(e.item.category.name, (spent.get(e.item.category.name) ?? 0) + Number(e.amount));

  const sum = (values: Iterable<number>) => round([...values].reduce((a, b) => a + b, 0));
  const total = sum(sales.map((s) => s.total)), totalElectronic = sum(electronic.values());
  const discounts = sales.filter((s) => s.discount > 0).map((s) => [s.discountNote || s.buyer, s.discount] as const);
  const totals = { credit: sum(credits.values()), discount: sum(discounts.map(([, n]) => n)), expense: sum(spent.values()) };
  const deduction = round(totals.credit + totals.discount + totals.expense);
  const toBank = round(total - totalElectronic - deduction);
  return {
    site, date: query.date, sold: [...sold], served: [...served], total, electronic: [...electronic], totalElectronic,
    litres: { before: litres(month), day: litres(sales) },
    credits: [...credits].sort(([a], [b]) => a.localeCompare(b)), discounts, spent: [...spent], totals, deduction, toBank, gap: round(cash.approved - toBank), cash, catalogue, stock,
  };
}
export type BaySheetData = Awaited<ReturnType<typeof baySheetData>>;

const L = (t: string): SheetCell => ({ t, bold: true, fill: true });
const V = (t: string): SheetCell => ({ t });
const one = (rows: SheetCell[][]) => rows.map((row) => [row]);
const GAP = 9.9075;

/** Feuille de Tour – Bay, as the old system printed it. */
export function renderBaySheet(d: BaySheetData, madeAt = new Date()) {
  const s = new Sheet(BAY_STYLE, "Stock Bay Report");
  const { doc } = s;
  const when = sheetDay(d.date);
  const rule = (y: number) => { s.line(PAGE.left, y - 0.375, PAGE.right, y - 0.375); s.line(PAGE.left, y + 0.375, PAGE.right, y + 0.375, "#484848"); };
  const banner = (top: number, text: string) => {
    doc.lineWidth(1.5).strokeColor("#333333").roundedRect(34.766, top, 537.748, 19.658, 3.75).stroke();
    s.text(text, 303.64, top + 12.576, { bold: true, align: "center" });
  };

  s.text("IKWIM ENERGIES LTD", PAGE.left, 41.342, { bold: true });
  s.text(`LOCATION: PSS ${d.site.name} ACTIVITY`, PAGE.left, 50.499, { bold: true });
  s.text(`SALES REPORT on ${when}`, PAGE.right, 59.657, { bold: true, align: "right" });
  rule(65.988);
  banner(74.988, "SUMMARY OF SALES IN RWF");

  // Left: what was sold, and how it was paid.
  let left = s.table(113.928, [37.391, 213.154, 276.203], one([
    [{ ...L("PRODUCTS"), span: 2 }],
    ...d.sold.map(([name, n]) => [V(name), V(fixed(n))]),
    ...d.served.map(([name, n]) => [L(name), V(String(Math.round(n)))]),
    [L("BALANCE"), V(fixed(d.total))],
  ]));
  left = s.table(left + GAP, [37.391, 195.781, 276.203], one([
    [{ ...L("ELECTRONIC MODE"), span: 2 }],
    ...d.electronic.map(([name, n]) => [L(name), V(whole(n))]),
    [V("TOTAL"), V(fixed(d.totalElectronic))],
  ]));
  // Right: the month's litres, and the day's money.
  let right = s.table(123.086, [282.953, 352.376, 423.56, 494.178, 557.889], one([
    [{ ...L("MOUVEMENT DES STOCK/CUMULS MENSUELS"), span: 4 }],
    ["PRODUCTS", "CUMUL(T-1)", "VETE-JOUR", "CUMUL"].map(L),
    [L("LUBES"), V(fixed(d.litres.before)), V(fixed(d.litres.day)), V(fixed(d.litres.before + d.litres.day))],
  ]));
  right = s.table(right + GAP, [282.953, 465.972, 557.889], one([
    [{ ...L("Deposit Analysis Summary"), span: 2 }],
    [L("VENTE TOTAL"), V(whole(d.total))],
    [L("TOTAL Electronic"), V(whole(d.totalElectronic))],
    [L("DEDUCTION SUR VENTES"), V(fixed(d.deduction))],
    [L("MONTANT TOTAL VERSE(F)"), V(fixed(d.toBank))],
    [L("CASH VERSE waiting Approval"), V(frw(d.cash.waiting))],
    [L("CASH VERSE"), V(d.cash.approved ? fixed(d.cash.approved) : "0")],
    [L("ECART (F-D)"), V(fixed(d.gap))],
  ]));

  // Deductions: below both columns, or on a page of its own when the lists are long.
  const rows = Math.max(d.credits.length + d.discounts.length + 6, d.spent.length + 5);
  let top = Math.max(left, right) + 46.756;
  if (top + 40 + rows * BAY_STYLE.minRow > 797 && rows < 50) { s.page(); top = 42; }
  banner(top, `DEDUCTION SUR VENTES (EXCLUDING MOMO CHARGES) (B) : ${fixed(d.deduction)} ${d.site.name}`);
  rule(top + 28.658);
  const list = top + 35.032, firstPage = doc.bufferedPageRange().count - 1;
  let low = s.table(list, [37.391, 247.605, 307.255], one([
    [L("VENTIS A CREDIT - CLIENTS"), V(fixed(d.totals.credit))],
    [L("Nom du client"), L("MONTANT")],
    ...d.credits.map(([name, n]) => [L(name), V(whole(n))]),
  ]));
  low = s.table(low + GAP, [37.391, 220.002, 307.255], one([
    [L("REMISES AUX CLIENTS"), V(fixed(d.totals.discount))],
    [L("BENEFICIARE"), L("MONTANT")],
    ...d.discounts.map(([name, n]) => [L(name), V(whole(n))]),
  ]));
  s.table(low + GAP, [37.391, 182.349, 307.255], one([[L("AVANCES"), V("0.00")], [L("Responsible"), L("MONTANT")]]));
  s.doc.switchToPage(firstPage);
  s.table(list + 37.598, [314.004, 433.918, 488.591, 557.889], one([
    ["Expense Name", "Pay Mode", "Total Amount"].map(V),
    ["Momo charges (0.5%)", "0.00", "0.00"].map(V),
    ...d.spent.map(([name, n]) => [L(name), L(""), L(fixed(n))]),
    [L("Total"), { ...L(frw(d.totals.expense)), span: 2 }],
  ]));

  // The stock, lubricants then everything else, each from a new page.
  const title = (text: string) => { s.page(); s.text(text, (PAGE.left + PAGE.right) / 2, 41.342, { bold: true, align: "center" }); };
  const groups = (...families: string[]) => families.flatMap((f) => d.catalogue.filter((c) => c.family === f)).flatMap((c) => c.groups);
  title(`Lubricants Inventory Report on ${when} ${d.site.name}`);
  stockTable(s, {
    top: 52.297, x: [34.391, 104.111, 155.517, 211.025, 280.7, 337.865, 387.184, 422.286, 462.443, 497.222, 525.812, 560.889],
    groups: groups("lubes"), rows: d.stock.filter((r) => r.family === "lubes"), decimals: 2, amount: "0.0",
  });
  title(`Spare Parts Stock Information on ${when} ${d.site.name}`);
  let end = stockTable(s, {
    top: 52.297, x: [34.391, 114.864, 163.232, 218.74, 288.415, 345.58, 392.721, 426.104, 464.514, 498.378, 525.812, 560.889],
    groups: groups("spares", "gas"), rows: d.stock.filter((r) => r.family === "spares" || r.family === "gas"), decimals: 2, amount: "0.00",
  });

  // Who made it, and when.
  if (end + 18.8 + 96 > 808) { s.page(); end = PAGE.top - 18.8; }
  const box = end + 18.773;
  doc.lineWidth(0.75).roundedRect(34.391, box, 526.498, 95.176, 5.6).fillAndStroke("#fcfcfc", "#d8d8d8");
  s.text("REPORT DONE BY", 42.266, box + 12.236, { bold: true, size: 6, color: "#4a4a4a", spacing: 0.6 });
  s.text(d.cash.reporter ?? "", 42.266, box + 24.72, { font: "Times-Bold", color: "#222222" });
  s.line(42.266, box + 34.6, 410.005, box + 34.6, "#333333");
  s.text("GENERATED DATE", 553.014, box + 51.236, { bold: true, size: 6, color: "#4a4a4a", align: "right" });
  s.text(new Date(madeAt.getTime() + KIGALI).toISOString().slice(0, 16).replace("T", " "), 553.014, box + 63.72, { font: "Times-Bold", color: "#222222", align: "right" });
  s.text("SIGNATURE", 553.014, box + 79.086, { size: 6, color: "#666666", align: "right", spacing: 0.45 });
  s.line(185.275, box + 88.426, 553.014, box + 88.426, "#333333");
  return s.finish();
}
