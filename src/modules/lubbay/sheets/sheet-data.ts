import type { Prisma, PrismaClient } from "../../../../prisma/generated/prisma/client.js";
import { NotFoundError } from "../../../utils/errors.js";
import { isSiteBound, type AuthUser } from "../../../shared/auth/context-user.js";
import { LubBayStockStatus } from "../lubbay-stock-status.js";
import { fixed, packOf, type Sheet, type SheetCell } from "./sheet-pdf.js";

export const round = (n: number) => Math.round(n * 100) / 100;
export const DAY = 86_400_000;
export const monthStart = (date: Date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
export const personName = (u: { firstName: string; lastName: string | null } | null | undefined) => [u?.firstName, u?.lastName].filter(Boolean).join(" ");

/** The product families a sheet speaks of, read off the Class (the top of the item tree). */
export type Family = "fuel" | "lubes" | "gas" | "spares";
export const familyOf = (className: string | undefined): Family =>
  /fuel/i.test(className ?? "") ? "fuel" : /lub/i.test(className ?? "") ? "lubes" : /^gas/i.test(className ?? "") ? "gas" : "spares";

/** The site a day sheet is for: the one asked for, or a site user's own. */
export async function sheetSite(db: PrismaClient, actor: AuthUser, siteId?: string) {
  const id = isSiteBound(actor) ? actor.siteId : siteId;
  const site = id ? await db.tblSite.findUnique({ where: { id }, select: { id: true, name: true } }) : null;
  if (!site) throw new NotFoundError("Site");
  return site;
}

/** Product groups in catalogue order: each Class's own Items, the ones with products under them. */
export async function productGroups(db: PrismaClient) {
  const classes = await db.item.findMany({
    where: { parentId: null, isService: false },
    select: {
      name: true,
      items: { where: { items: { some: {} } }, select: { name: true }, orderBy: [{ createdAt: "asc" }, { name: "asc" }] },
    },
    orderBy: [{ createdAt: "asc" }, { name: "asc" }],
  });
  return classes.map((c) => ({ class: c.name, family: familyOf(c.name), groups: c.items.map((i) => i.name) }));
}
/** `RUBIA XT 15W40 5L`; a name that already says its size (`CYLINDER total 12KG`) is left as it is. */
export const packLabel = (name: string, bottle: string) =>
  (!bottle || name.toLowerCase().endsWith(bottle.toLowerCase()) && bottle.length > 1 ? name : `${name} ${bottle}`);
/** The group a product is listed under: its Item, or its Class when it sits right under it. */
export const groupOf = (path: string[]) => (path.length > 2 ? path[path.length - 2] : path[0]) ?? "—";

const saleSelect = {
  id: true, saleNo: true, note: true, total: true, discount: true, discountNote: true, customerName: true, saleDate: true,
  client: { select: { id: true, name: true } }, site: { select: { name: true } },
  lines: {
    orderBy: { id: "asc" },
    select: {
      itemId: true, quantity: true, factor: true, total: true, isService: true,
      item: { select: { name: true, itemClass: { select: { name: true, itemClass: { select: { name: true } } } } } },
      itemUnit: { select: { id: true, unit: { select: { code: true } } } },
      picks: { orderBy: { id: "asc" }, select: { quantity: true, batch: { select: { itemUnit: { select: { id: true, unit: { select: { code: true } } } } } } } },
    },
  },
  payments: { select: { amount: true, account: { select: { id: true, name: true, code: true, type: true } } } },
} satisfies Prisma.LubBaySaleSelect;

/** An account as the old sheets named it. */
export const accountLabel = (account: { name: string; type: string }) => (account.type === "mobileMoney" ? "MoMo" : account.name);

/** Approved bay sales, each line shared out over the packs it was drawn from, in litres (pieces). */
export async function baySales(db: PrismaClient, where: Prisma.LubBaySaleWhereInput) {
  const sales = await db.lubBaySale.findMany({ where: { ...where, status: "approved" }, select: saleSelect, orderBy: [{ saleDate: "asc" }, { createdAt: "asc" }] });
  return sales.map(({ lines, payments, total, discount, note, ...sale }) => {
    const paid = round(payments.reduce((sum, p) => sum + Number(p.amount), 0));
    return {
      ...sale,
      /** A sale brought over from the old system keeps the code it had there. */
      code: /^Old system (\S+)/.exec(note ?? "")?.[1] ?? sale.saleNo,
      buyer: sale.client?.name ?? sale.customerName ?? "—",
      total: Number(total), discount: Number(discount), credit: round(Number(total) - Number(discount) - paid),
      payments: payments.map((p) => ({ account: p.account, amount: Number(p.amount) })),
      lines: lines.flatMap((line) => {
        const path = [line.item.itemClass?.itemClass?.name, line.item.itemClass?.name, line.item.name].filter((n): n is string => Boolean(n));
        const base = Number(line.quantity) * (line.factor || 1), amount = Number(line.total);
        const own = { itemId: line.itemId, name: line.item.name, path, isService: line.isService };
        const drawn = line.picks.reduce((sum, p) => sum + Number(p.quantity), 0);
        if (!line.picks.length || drawn <= 0) return [{ ...own, unitId: line.itemUnit.id, unit: line.itemUnit.unit.code, quantity: base, amount }];
        const parts = new Map<string, { unit: string; quantity: number }>();
        for (const p of line.picks) {
          const u = p.batch.itemUnit, row = parts.get(u.id) ?? { unit: u.unit.code, quantity: 0 };
          row.quantity += Number(p.quantity); parts.set(u.id, row);
        }
        return [...parts].map(([unitId, p]) => ({ ...own, unitId, unit: p.unit, quantity: round(p.quantity), amount: round(amount * (p.quantity / drawn)) }));
      }),
    };
  });
}
export type BaySale = Awaited<ReturnType<typeof baySales>>[number];

/** What a site spent on a day: everything declared and not turned down. */
export const dayExpenses = (db: PrismaClient, siteId: string, date: Date) => db.expense.findMany({
  where: { siteId, expenseDate: date, status: { in: ["pending", "approved", "paid"] } },
  select: { amount: true, description: true, item: { select: { name: true, category: { select: { name: true } } } } },
  orderBy: { createdAt: "asc" },
});

/** The day's banked cash: waiting, approved, who reported it and who approved it. */
export async function dayCash(db: PrismaClient, siteId: string, date: Date) {
  const person = { select: { firstName: true, lastName: true } } as const;
  const rows = await db.cashReport.findMany({
    where: { siteId, salesDate: date, status: { not: "rejected" } },
    select: { amount: true, status: true, reporter: person, decider: person }, orderBy: { createdAt: "asc" },
  });
  const sum = (status: string) => round(rows.filter((r) => r.status === status).reduce((s, r) => s + Number(r.amount), 0));
  return {
    waiting: sum("pending"), approved: sum("approved"),
    reporter: personName(rows[0]?.reporter) || null,
    approver: personName(rows.findLast((r) => r.status === "approved")?.decider) || null,
    settled: rows.length > 0 && rows.every((r) => r.status === "approved"),
  };
}

/** The site's stock for a day, pack by pack in litres (pieces), under its product group. */
export async function dayStock(db: PrismaClient, actor: AuthUser, siteId: string, date: Date, sales: BaySale[]) {
  const status = await new LubBayStockStatus(db).report(
    { siteId, startDate: date, endDate: new Date(date.getTime() + DAY - 1), page: 1, pageSize: Number.MAX_SAFE_INTEGER, search: undefined }, actor);
  const sold = new Map<string, { quantity: number; amount: number }>();
  for (const line of sales.flatMap((s) => s.lines)) {
    if (line.isService) continue;
    const key = `${line.itemId}|${line.unit}`, row = sold.get(key) ?? { quantity: 0, amount: 0 };
    row.quantity += line.quantity; row.amount += line.amount; sold.set(key, row);
  }
  return status.items.map((row) => {
    const day = sold.get(`${row.item.id}|${row.unit.code}`);
    return {
      family: familyOf(row.item.path[0]), group: groupOf(row.item.path),
      label: packLabel(row.item.name, packOf(row.unit.code).bottle),
      opening: row.opening, received: row.in, sent: round(row.out + row.returned), adjust: row.adjust, sold: row.sold,
      price: day && day.quantity ? day.amount / day.quantity : row.sellingPrice === null ? 0 : row.sellingPrice / (row.size || 1),
      amount: round(day?.amount ?? 0), closing: row.closing,
    };
  });
}
export type StockRow = Awaited<ReturnType<typeof dayStock>>[number];

const HEAD = ["DESIGNATION\nPRODUCT", "STOCK\nDEBUT(EN\nLTS)", "RECEPTIONS", "RECEIP/INTERNE", "TRANSFERTS", "QUANTITE\nVENDUR", "P.UNIT\nVENTE", "TOTAL\nVENTES", "STOCK\nFIN", "Real\nstock", "Amount"];

/**
 * The stock table of both sheets: every product group, empty ones included,
 * its packs under it. RECEIP/INTERNE is "-" unless a stock count changed the
 * pack that day, so a row always adds up.
 */
export function stockTable(sheet: Sheet, o: {
  top: number; x: number[]; groups: string[]; rows: StockRow[]; decimals: number; amount: string; onBreak?: (sheet: Sheet) => number;
}) {
  // A product right under its Class has no group of its own: listed last, under the Class.
  const names = [...o.groups, ...[...new Set(o.rows.map((r) => r.group))].filter((g) => !o.groups.includes(g)).sort()];
  const q = (n: number) => fixed(n, o.decimals);
  const body = names.flatMap((name): SheetCell[][][] => [
    [[{ t: name, bold: true, fill: true, span: HEAD.length }]],
    ...o.rows.filter((r) => r.group === name).map((r) => [[
      r.label, q(r.opening), fixed(r.received), r.adjust ? fixed(r.adjust) : "-", fixed(r.sent), q(r.sold),
      fixed(r.price, 0), fixed(r.amount, 0), q(r.closing), q(0), o.amount,
    ].map((t): SheetCell => ({ t }))]),
  ]);
  return sheet.table(o.top, o.x, body, [HEAD.map((t) => ({ t, bold: true, fill: true }))], o.onBreak);
}
