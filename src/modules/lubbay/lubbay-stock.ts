import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { NotFoundError } from "../../utils/errors.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { day, itemRef, presentItem } from "./lubbay-shared.js";
import type { StockQuery } from "./lubbay.schema.js";

type BatchRow = { id: string; quantity: number; expirationDate: string | null; unitCost: number | null; receiptNo: string; lotNumber: string | null };

/** Batches folded into one row per item: total, value and the soonest expiry. */
function byItem(rows: Array<{ item: Parameters<typeof presentItem>[0]; batch: BatchRow }>) {
  const items = new Map<string, { item: ReturnType<typeof presentItem>; quantity: number; value: number; hasCost: boolean; nextExpiry: string | null; batches: BatchRow[] }>();
  for (const { item, batch } of rows) {
    const entry = items.get(item.id) ?? { item: presentItem(item), quantity: 0, value: 0, hasCost: true, nextExpiry: null, batches: [] };
    entry.quantity += batch.quantity;
    if (batch.unitCost === null) entry.hasCost = false;
    else entry.value += batch.unitCost * batch.quantity;
    if (batch.expirationDate && (!entry.nextExpiry || batch.expirationDate < entry.nextExpiry)) entry.nextExpiry = batch.expirationDate;
    entry.batches.push(batch);
    items.set(item.id, entry);
  }
  return [...items.values()]
    .map((entry) => ({
      ...entry,
      quantity: Math.round(entry.quantity * 100) / 100,
      value: Math.round(entry.value * 100) / 100,
      batches: entry.batches.sort((a, b) => (a.expirationDate ?? "9999").localeCompare(b.expirationDate ?? "9999")),
    }))
    .sort((a, b) => a.item.path.join(" › ").localeCompare(b.item.path.join(" › ")));
}

/**
 * What is on hand, at central or at one site, one row per item with its
 * batches under it. Only batches with something left are listed: an emptied
 * batch is history, and the ledger keeps it.
 */
export class LubBayStock {
  constructor(private db: PrismaClient) {}

  async view(query: StockQuery, actor: AuthUser) {
    // Site staff see their own site's stock, whatever they ask for.
    const siteId = isSiteBound(actor) ? actor.siteId : query.siteId;
    if (isSiteBound(actor) && !siteId) throw new NotFoundError("Your site");
    const search = query.search ? { name: { contains: query.search } } : undefined;

    if (!siteId) {
      const batches = await this.db.lubBayBatch.findMany({
        where: { onHand: { gt: 0 }, ...(search ? { item: search } : {}) },
        select: {
          id: true, onHand: true, expirationDate: true, unitCost: true, item: itemRef,
          receiptLine: { select: { lotNumber: true, receipt: { select: { receiptNo: true } } } },
        },
      });
      return {
        level: "central" as const, site: null,
        items: byItem(batches.map((batch) => ({
          item: batch.item,
          batch: {
            id: batch.id, quantity: Number(batch.onHand), expirationDate: day(batch.expirationDate),
            unitCost: batch.unitCost === null ? null : Number(batch.unitCost),
            receiptNo: batch.receiptLine.receipt.receiptNo, lotNumber: batch.receiptLine.lotNumber,
          },
        }))),
      };
    }

    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } });
    if (!site) throw new NotFoundError("Site");
    const rows = await this.db.lubBaySiteStock.findMany({
      where: { siteId, quantity: { gt: 0 }, ...(search ? { item: search } : {}) },
      select: {
        quantity: true, item: itemRef,
        batch: { select: { id: true, expirationDate: true, unitCost: true, receiptLine: { select: { lotNumber: true, receipt: { select: { receiptNo: true } } } } } },
      },
    });
    return {
      level: "site" as const, site,
      items: byItem(rows.map((row) => ({
        item: row.item,
        batch: {
          id: row.batch.id, quantity: Number(row.quantity), expirationDate: day(row.batch.expirationDate),
          unitCost: row.batch.unitCost === null ? null : Number(row.batch.unitCost),
          receiptNo: row.batch.receiptLine.receipt.receiptNo, lotNumber: row.batch.receiptLine.lotNumber,
        },
      }))),
    };
  }

  /** What the receipt and transfer forms may pick: stocked items with their units, and what central holds. */
  async options() {
    const [items, held, sites, suppliers] = await Promise.all([
      this.db.item.findMany({
        where: { status: "active", parentId: { not: null }, items: { none: {} } },
        select: {
          ...itemRef.select,
          parentId: true,
          // Where it sits, so a form can filter by Class › Item like the Items page.
          itemClass: { select: { name: true, parentId: true, itemClass: { select: { name: true } } } },
          itemUnits: {
            where: { status: "active" }, orderBy: { factorialValue: "asc" },
            select: {
              id: true, factorialValue: true, unit: { select: { id: true, code: true, name: true } },
              lubBayOrderPrices: { where: { status: "active" }, take: 1, select: { price: true } },
            },
          },
        },
        orderBy: { name: "asc" },
      }),
      this.db.lubBayBatch.groupBy({ by: ["itemId"], where: { onHand: { gt: 0 } }, _sum: { onHand: true } }),
      this.db.tblSite.findMany({ where: { status: "active" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.supplier.findMany({ where: { status: "active" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    const onHand = new Map(held.map((row) => [row.itemId, Number(row._sum.onHand ?? 0)]));
    return {
      items: items
        .filter((item) => item.itemUnits.length > 0)
        .map(({ itemUnits, parentId, ...item }) => ({
          ...presentItem(item),
          /** The Class it is under, and the Item filter it answers to (itself when directly under a Class). */
          classId: item.itemClass?.parentId ?? parentId!,
          groupId: item.itemClass?.parentId ? parentId! : item.id,
          // `orderPrice`: the Order Pricing U.P in force, which a P.O line copies.
          units: itemUnits.map(({ lubBayOrderPrices, ...unit }) => ({
            ...unit, orderPrice: lubBayOrderPrices[0] ? Number(lubBayOrderPrices[0].price) : null,
          })),
          centralOnHand: onHand.get(item.id) ?? 0,
        })),
      sites,
      suppliers,
    };
  }
}
