import { sortRowsBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { NotFoundError } from "../../utils/errors.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { tradedUnder } from "../items/items-catalogue.js";
import { day, itemRef, presentItem, unitRef } from "./lubbay-shared.js";
import { purchasePricesOf, sellingPricesOf } from "./lubbay-site-prices.js";
import { orderSellingPricesOf } from "./lubbay-order-prices.js";
import type { StockStatusQuery } from "./lubbay.schema.js";

type Kind = "receipt" | "transferOut" | "transferIn" | "transferShort" | "transferReturn" | "sale" | "saleReturn"
  | "countAdjust" | "packOpenOut" | "packOpenIn" | "returnOut" | "returnIn" | "returnShort" | "adjustIn" | "adjustOut";
/**
 * Which column each ledger kind feeds. A shortfall is a record, not a
 * movement. In / Out / Sold are amounts; Adjust is signed — a count's
 * difference, and a pack opened at a site (the pack out, its contents in).
 * A cancelled sale gives back what it sold. Returned is a transfer sent back:
 * out of a site when sent (a cancelled one comes back off it), into central
 * when received.
 */
const COLUMN: Record<Kind, "in" | "out" | "sold" | "adjust" | "returned" | null> = {
  receipt: "in", transferReturn: "in", transferIn: "in", transferOut: "out", sale: "sold", saleReturn: "sold",
  countAdjust: "adjust", packOpenOut: "adjust", packOpenIn: "adjust", transferShort: null,
  returnOut: "returned", returnIn: "returned", returnShort: null,
  // Adjustment IN/OUT: signed, with the counts.
  adjustIn: "adjust", adjustOut: "adjust",
};
const NOTES = ["transferShort", "returnShort"] as const;
const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Stock status for a period, read off the ledger (LubBayStockMove), never off
 * the balances, so any past period can be asked for. Per item, in its base
 * unit: Opening (everything before the start), In (receipts and cancelled
 * transfers back at central; transfers received at a site), Out (transfers
 * sent from central), Sold (bay sales at a site), Adjust (counts and packs
 * opened, signed), Closing = Opening + In − Out − Sold + Adjust, and its Valuation — each batch's closing at that batch's cost.
 * Movements are dated when they were entered.
 *
 * One row per item unit: a pack is its own product in stock, held in the unit
 * it was bought in (a 12X1L carton, a litre). Every figure is SHOWN in the
 * item's base unit — 5 cartons of 12X1L read 60 LT — because that is how stock
 * is read; only a sale draws on it through the base unit, from any unit of the
 * item. Valuation is what is held at its cost, unchanged by the conversion.
 * Paged by item, not by row: an item's units always come on the same page, one
 * after another, so a 12X1L carton and a 208X1L drum of one oil are read together.
 */
export class LubBayStockStatus {
  constructor(private db: PrismaClient) {}

  /**
   * `inPacks` (the Stock status page): every quantity in the pack it is held
   * in, as documents are typed — 180 L on 3X5L reads 12 — and a batch's cost
   * per pack; prices are per pack as Order Pricing stores them anyway. Without
   * it (the printed day sheets), quantities stay in the base measure.
   */
  async report(query: StockStatusQuery, actor: AuthUser, { inPacks = false }: { inPacks?: boolean } = {}) {
    const siteId = isSiteBound(actor) ? actor.siteId : query.siteId;
    if (isSiteBound(actor) && !siteId) throw new NotFoundError("Your site");
    const site = siteId ? await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } }) : null;
    if (siteId && !site) throw new NotFoundError("Site");

    const itemWhere: Prisma.ItemWhereInput = {
      AND: [
        tradedUnder(query),
        ...(query.search ? [{ OR: [{ name: { contains: query.search } }, { itemCode: { contains: query.search } }] }] : []),
      ],
    };
    const where: Prisma.LubBayStockMoveWhereInput = {
      ...(siteId ? { level: "site", siteId } : { level: "central" }),
      item: itemWhere,
      kind: { notIn: [...NOTES] },
    };
    const [before, during] = await Promise.all([
      query.startDate
        ? this.db.lubBayStockMove.groupBy({ by: ["batchId"], where: { ...where, createdAt: { lt: query.startDate } }, _sum: { quantity: true } })
        : Promise.resolve([]),
      this.db.lubBayStockMove.groupBy({
        by: ["batchId", "kind"],
        where: { ...where, createdAt: { ...(query.startDate ? { gte: query.startDate } : {}), ...(query.endDate ? { lte: query.endDate } : {}) } },
        _sum: { quantity: true },
      }),
    ]);

    // Returned: what went back — off a site's closing, onto central's.
    const returnSign = siteId ? -1 : 1;
    type Cell = { opening: number; in: number; out: number; sold: number; adjust: number; returned: number };
    const perBatch = new Map<string, Cell>();
    const cell = (batchId: string) => {
      let row = perBatch.get(batchId);
      if (!row) perBatch.set(batchId, (row = { opening: 0, in: 0, out: 0, sold: 0, adjust: 0, returned: 0 }));
      return row;
    };
    for (const row of before) cell(row.batchId).opening += Number(row._sum.quantity ?? 0);
    for (const row of during) {
      const column = COLUMN[row.kind as Kind];
      const quantity = Number(row._sum.quantity ?? 0);
      if (column === "adjust") cell(row.batchId).adjust += quantity;
      // Signed in the ledger; shown as what went back (a cancelled return's way back comes off it).
      else if (column === "returned") cell(row.batchId).returned += quantity * returnSign;
      // Sold is what left (negative rows); a cancelled sale's return comes off it.
      else if (column === "sold") cell(row.batchId).sold -= quantity;
      else if (column) cell(row.batchId)[column] += Math.abs(quantity);
    }

    const batches = await this.db.lubBayBatch.findMany({
      where: { id: { in: [...perBatch.keys()] } },
      select: { id: true, expirationDate: true, unitCost: true, item: itemRef, itemUnit: unitRef, reference: true, lotNumber: true },
    });

    const items = new Map<string, {
      item: ReturnType<typeof presentItem>; unit: { id: string; code: string; name: string; itemUnitId: string }; size: number; opening: number; in: number; out: number; sold: number; adjust: number; returned: number; closing: number;
      valuation: number; hasCost: boolean;
      batches: Array<{ id: string; receiptNo: string; lotNumber: string | null; expirationDate: string | null; unitCost: number | null; closing: number }>;
    }>();
    for (const batch of batches) {
      const c = perBatch.get(batch.id)!;
      const closing = c.opening + c.in - c.out - c.sold + c.adjust + c.returned * returnSign;
      const unitCost = batch.unitCost === null ? null : Number(batch.unitCost);
      // Held in the base measure already (12 L on a 12X1L carton); `size` lets a page show packs too.
      const key = batch.itemUnit.id;
      const entry = items.get(key) ?? {
        item: presentItem(batch.item), unit: { ...batch.itemUnit.unit, itemUnitId: batch.itemUnit.id }, size: Number(batch.itemUnit.factorialValue), opening: 0, in: 0, out: 0, sold: 0, adjust: 0, returned: 0, closing: 0, valuation: 0, hasCost: true, batches: [],
      };
      entry.opening += c.opening; entry.in += c.in; entry.out += c.out; entry.sold += c.sold;
      entry.adjust += c.adjust; entry.returned += c.returned; entry.closing += closing;
      if (closing > 0) {
        if (unitCost === null) entry.hasCost = false;
        else entry.valuation += closing * unitCost;
        entry.batches.push({
          id: batch.id, receiptNo: batch.reference, lotNumber: batch.lotNumber,
          // In the base measure, with the cost per base unit, so closing × unitCost is the batch's value.
          expirationDate: day(batch.expirationDate), unitCost, closing: round(closing),
        });
      }
      items.set(key, entry);
    }

    const rows = [...items.values()]
      .map((entry) => ({
        ...entry,
        key: `${entry.item.id}:${entry.unit.id}`,
        opening: round(entry.opening), in: round(entry.in), out: round(entry.out), sold: round(entry.sold), adjust: round(entry.adjust), returned: round(entry.returned),
        closing: round(entry.closing), valuation: round(entry.valuation),
        nextExpiry: entry.batches.map((b) => b.expirationDate).filter((d): d is string => Boolean(d)).sort()[0] ?? null,
        batches: entry.batches.sort((a, b) => (a.expirationDate ?? "9999").localeCompare(b.expirationDate ?? "9999")),
      }))
      // Nothing to say: no stock at the start, none moved, none left.
      .filter((row) => row.opening || row.in || row.out || row.sold || row.adjust || row.returned || row.closing)
      // By category (the path above the product), then product, then unit: each category is one section.
      .sort((a, b) => a.item.path.slice(0, -1).join(" › ").localeCompare(b.item.path.slice(0, -1).join(" › "))
        || a.item.name.localeCompare(b.item.name) || a.item.id.localeCompare(b.item.id) || a.unit.code.localeCompare(b.unit.code));

    // Every site shares the Order Pricing P.Price and U/S.Price; a site differs only where it has its own.
    const unitIds = rows.map((row) => row.unit.itemUnitId);
    const [purchase, selling] = await Promise.all([
      purchasePricesOf(this.db, siteId ?? null, unitIds),
      siteId
        ? sellingPricesOf(this.db, siteId, unitIds).then((map) => new Map([...map].map(([id, row]) => [id, Number(row.price)])))
        : orderSellingPricesOf(this.db, unitIds),
    ]);
    const pack = (n: number, size: number) => (inPacks ? round(n / (size || 1)) : n);
    const priced = rows.map(({ unit: { itemUnitId, ...unit }, ...base }) => {
      const size = base.size || 1;
      // Valuation is worked out in the base measure below; only what is shown changes.
      const row = !inPacks ? base : {
        ...base,
        opening: pack(base.opening, size), in: pack(base.in, size), out: pack(base.out, size), sold: pack(base.sold, size),
        adjust: pack(base.adjust, size), returned: pack(base.returned, size), closing: pack(base.closing, size),
        batches: base.batches.map((b) => ({ ...b, closing: pack(b.closing, size), unitCost: b.unitCost === null ? null : Math.round(b.unitCost * size * 10000) / 10000 })),
      };
      const purchasePrice = purchase.get(itemUnitId) ?? null;
      // Valued at the P.Price (Order Pricing, or the site's own), per litre / piece as the balance is held;
      // the batches' own cost only where no P.Price is set (old batches carried a placeholder cost).
      const valuation = purchasePrice === null ? base.valuation : round(Math.max(base.closing, 0) * (purchasePrice / size));
      return {
        // The pack's own id goes with it: the drawer asks for its movements by it.
        ...row, unit: { ...unit, itemUnitId }, valuation, hasCost: purchasePrice !== null || row.hasCost,
        purchasePrice,
        sellingPrice: selling.get(itemUnitId) ?? null,
        // Every movement in two columns, so a row reads Opening + In − Out = Balance: returns go
        // into central and off a site; a count's net difference is an in when up, an out when down.
        totalIn: round(row.in + (siteId ? 0 : row.returned) + Math.max(row.adjust, 0)),
        totalOut: round(row.out + row.sold + (siteId ? row.returned : 0) + Math.max(-row.adjust, 0)),
      };
    });

    // A column sort asked for replaces the category sections (stable, so ties keep them).
    sortRowsBy(priced, query);
    const valuation = priced.reduce((sum, row) => sum + row.valuation, 0);
    // Items in the order their rows are sorted; a page is pageSize items, with all their units.
    const itemIds = [...new Set(priced.map((row) => row.item.id))];
    const page = query.page, pageSize = query.pageSize;
    const onPage = new Set(itemIds.slice((page - 1) * pageSize, page * pageSize));
    return {
      level: siteId ? ("site" as const) : ("central" as const),
      site,
      totals: { valuation: round(valuation), items: itemIds.length, units: priced.length },
      items: priced.filter((row) => onPage.has(row.item.id)),
      pagination: { page, pageSize, total: itemIds.length, totalPages: Math.ceil(itemIds.length / pageSize) },
    };
  }
}
