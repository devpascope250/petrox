import type { PrismaClient } from "../../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../../shared/auth/context-user.js";
import { tradedUnder } from "../../items/items-catalogue.js";
import { DAY, baySales, round } from "./sheet-data.js";
import { packOf } from "./sheet-pdf.js";

/**
 * Monthly Sales Report by Day: litres (pieces) sold of each pack, one column
 * per day of the period — the old system's monthly_sales_report (Sells Product
 * Monthly); with measure "amount", what they sold for (Sells Amount Monthly).
 * Narrowed to a Class, and to one Item under it.
 */
export async function salesByDay(db: PrismaClient, query: { startDate: Date; endDate: Date; siteId?: string; classId?: string; itemId?: string; measure?: "quantity" | "amount" }, actor: AuthUser) {
  const siteId = isSiteBound(actor) ? (actor.siteId ?? "none") : query.siteId;
  const [sales, classes] = await Promise.all([
    baySales(db, { ...(siteId ? { siteId } : {}), saleDate: { gte: query.startDate, lte: query.endDate } }),
    db.item.findMany({ where: { parentId: null, isService: false, NOT: { name: { contains: "FUEL" } } }, select: { id: true, name: true }, orderBy: { createdAt: "asc" } }),
  ]);
  const only = query.classId ? classes.find((c) => c.id === query.classId) : undefined;
  // The Items of the chosen Class, to pick from; with one chosen, what is sold under it.
  const classItems = only ? await db.item.findMany({ where: { parentId: only.id }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];
  const item = only ? classItems.find((i) => i.id === query.itemId) : undefined;
  const traded = item ? new Set((await db.item.findMany({ where: tradedUnder({ itemId: item.id }), select: { id: true } })).map((i) => i.id)) : null;
  const days: string[] = [];
  for (let d = query.startDate; d <= query.endDate; d = new Date(d.getTime() + DAY)) days.push(d.toISOString().slice(0, 10));
  const rows = new Map<string, { product: string; unit: string; quantities: number[] }>();
  for (const sale of sales) {
    const at = days.indexOf(sale.saleDate.toISOString().slice(0, 10));
    for (const line of sale.lines) {
      if (line.isService || (only && line.path[0] !== only.name) || (traded && !traded.has(line.itemId))) continue;
      const pack = packOf(line.unit);
      const row = rows.get(line.unitId) ?? { product: `${line.name} - ${pack.count}`, unit: pack.bottle, quantities: days.map(() => 0) };
      row.quantities[at] = round(row.quantities[at]! + (query.measure === "amount" ? line.amount : line.quantity)); rows.set(line.unitId, row);
    }
  }
  const sum = (list: number[]) => round(list.reduce((a, b) => a + b, 0));
  const items = [...rows].map(([key, row]) => ({ key, ...row, total: sum(row.quantities) }))
    .sort((a, b) => a.product.localeCompare(b.product, "en") || a.unit.localeCompare(b.unit));
  const totals = days.map((_, i) => sum(items.map((r) => r.quantities[i]!)));
  return { measure: query.measure ?? "quantity", days, class: only ?? null, classes, item: item ?? null, classItems, items, totals, total: sum(totals) };
}

/** Client Loans Report: what clients took on credit at the bays, a row per pack — the old client_loans_report, which left services out. */
export async function clientLoans(db: PrismaClient, query: { startDate: Date; endDate: Date; siteId?: string }, actor: AuthUser) {
  const siteId = isSiteBound(actor) ? (actor.siteId ?? "none") : query.siteId;
  const sales = await baySales(db, { ...(siteId ? { siteId } : {}), saleDate: { gte: query.startDate, lte: query.endDate } });
  const rows = sales.filter((s) => s.credit > 0).flatMap((s) => s.lines.filter((line) => !line.isService).map((line) => {
    const pack = packOf(line.unit);
    return {
      code: s.code, date: s.saleDate.toISOString().slice(0, 10), site: s.site.name, client: s.buyer,
      product: `${line.name} - ${pack.count}`, unit: pack.bottle, quantity: line.quantity,
      // Part paid at the counter: each line carries its share of what is left.
      amount: round(line.amount * (s.credit / s.total)),
    };
  }));
  return { rows, totals: { quantity: round(rows.reduce((a, r) => a + r.quantity, 0)), amount: round(rows.reduce((a, r) => a + r.amount, 0)) } };
}
