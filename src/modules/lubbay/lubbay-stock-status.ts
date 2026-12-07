import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { NotFoundError } from "../../utils/errors.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { tradedUnder } from "../items/items-catalogue.js";
import { day, itemRef, presentItem, unitRef } from "./lubbay-shared.js";
import type { StockStatusQuery } from "./lubbay.schema.js";

type Kind = "receipt" | "transferOut" | "transferIn" | "transferShort" | "transferReturn" | "sale" | "saleReturn"
  | "countAdjust" | "packOpenOut" | "packOpenIn";
/**
 * Which column each ledger kind feeds. A shortfall is a record, not a
 * movement. In / Out / Sold are amounts; Adjust is signed — a count's
 * difference, and a pack opened at a site (the pack out, its contents in).
 * A cancelled sale gives back what it sold.
 */
const COLUMN: Record<Kind, "in" | "out" | "sold" | "adjust" | null> = {
  receipt: "in", transferReturn: "in", transferIn: "in", transferOut: "out", sale: "sold", saleReturn: "sold",
  countAdjust: "adjust", packOpenOut: "adjust", packOpenIn: "adjust", transferShort: null,
};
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
 * One row per item unit: a pack is its own product in stock, so a batch is
 * counted in the unit it was bought in (a 12X1L carton, a litre) and every
 * figure is in that unit, as it is — never converted through the base unit.
 */
export class LubBayStockStatus {
  constructor(private db: PrismaClient) {}

  async report(query: StockStatusQuery, actor: AuthUser) {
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
      kind: { not: "transferShort" },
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

    type Cell = { opening: number; in: number; out: number; sold: number; adjust: number };
    const perBatch = new Map<string, Cell>();
    const cell = (batchId: string) => {
      let row = perBatch.get(batchId);
      if (!row) perBatch.set(batchId, (row = { opening: 0, in: 0, out: 0, sold: 0, adjust: 0 }));
      return row;
    };
    for (const row of before) cell(row.batchId).opening += Number(row._sum.quantity ?? 0);
    for (const row of during) {
      const column = COLUMN[row.kind as Kind];
      const quantity = Number(row._sum.quantity ?? 0);
      if (column === "adjust") cell(row.batchId).adjust += quantity;
      // Sold is what left (negative rows); a cancelled sale's return comes off it.
      else if (column === "sold") cell(row.batchId).sold -= quantity;
      else if (column) cell(row.batchId)[column] += Math.abs(quantity);
    }

    const batches = await this.db.lubBayBatch.findMany({
      where: { id: { in: [...perBatch.keys()] } },
      select: { id: true, expirationDate: true, unitCost: true, item: itemRef, itemUnit: unitRef, reference: true, lotNumber: true },
    });

    const items = new Map<string, {
      item: ReturnType<typeof presentItem>; unit: { id: string; code: string; name: string }; opening: number; in: number; out: number; sold: number; adjust: number; closing: number;
      valuation: number; hasCost: boolean;
      batches: Array<{ id: string; receiptNo: string; lotNumber: string | null; expirationDate: string | null; unitCost: number | null; closing: number }>;
    }>();
    for (const batch of batches) {
      const c = perBatch.get(batch.id)!;
      const closing = c.opening + c.in - c.out - c.sold + c.adjust;
      const unitCost = batch.unitCost === null ? null : Number(batch.unitCost);
      const key = batch.itemUnit.id;
      const entry = items.get(key) ?? {
        item: presentItem(batch.item), unit: batch.itemUnit.unit, opening: 0, in: 0, out: 0, sold: 0, adjust: 0, closing: 0, valuation: 0, hasCost: true, batches: [],
      };
      entry.opening += c.opening; entry.in += c.in; entry.out += c.out; entry.sold += c.sold; entry.adjust += c.adjust; entry.closing += closing;
      if (closing > 0) {
        if (unitCost === null) entry.hasCost = false;
        else entry.valuation += closing * unitCost;
        entry.batches.push({
          id: batch.id, receiptNo: batch.reference, lotNumber: batch.lotNumber,
          expirationDate: day(batch.expirationDate), unitCost, closing: round(closing),
        });
      }
      items.set(key, entry);
    }

    const rows = [...items.values()]
      .map((entry) => ({
        ...entry,
        key: `${entry.item.id}:${entry.unit.id}`,
        opening: round(entry.opening), in: round(entry.in), out: round(entry.out), sold: round(entry.sold), adjust: round(entry.adjust),
        closing: round(entry.closing), valuation: round(entry.valuation),
        nextExpiry: entry.batches.map((b) => b.expirationDate).filter((d): d is string => Boolean(d)).sort()[0] ?? null,
        batches: entry.batches.sort((a, b) => (a.expirationDate ?? "9999").localeCompare(b.expirationDate ?? "9999")),
      }))
      // Nothing to say: no stock at the start, none moved, none left.
      .filter((row) => row.opening || row.in || row.out || row.sold || row.adjust || row.closing)
      .sort((a, b) => a.item.path.join(" › ").localeCompare(b.item.path.join(" › ")) || a.unit.code.localeCompare(b.unit.code));

    const totals = rows.reduce(
      (sum, row) => ({ valuation: sum.valuation + row.valuation }),
      { valuation: 0 },
    );
    const page = query.page, pageSize = query.pageSize;
    return {
      level: siteId ? ("site" as const) : ("central" as const),
      site,
      totals: { valuation: round(totals.valuation), items: rows.length },
      items: rows.slice((page - 1) * pageSize, page * pageSize),
      pagination: { page, pageSize, total: rows.length, totalPages: Math.ceil(rows.length / pageSize) },
    };
  }
}
