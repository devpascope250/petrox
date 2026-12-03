import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { NotFoundError } from "../../utils/errors.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { tradedUnder } from "../items/items-catalogue.js";
import { day, itemRef, presentItem, unitRef } from "./lubbay-shared.js";
import type { StockStatusQuery } from "./lubbay.schema.js";

type Kind = "receipt" | "transferOut" | "transferIn" | "transferShort" | "transferReturn" | "sale";
/** Which column each ledger kind feeds. A shortfall is a record, not a movement. */
const COLUMN: Record<Kind, "in" | "out" | "sold" | null> = {
  receipt: "in", transferReturn: "in", transferIn: "in", transferOut: "out", sale: "sold", transferShort: null,
};
const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Stock status for a period, read off the ledger (LubBayStockMove), never off
 * the balances, so any past period can be asked for. Per item, in its base
 * unit: Opening (everything before the start), In (receipts and cancelled
 * transfers back at central; transfers received at a site), Out (transfers
 * sent from central), Sold (bay sales at a site), Closing = Opening + In −
 * Out − Sold, and its Valuation — each batch's closing at that batch's cost.
 * Movements are dated when they were entered.
 *
 * One row per item unit: a batch belongs to the unit it was received in (a
 * 12X1L carton, a litre), and every movement of the batch follows it. The
 * figures stay in the base unit with `factor` beside them — the unit's size
 * as it was when received — so the page shows 28 × 12X1L and 336 L.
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

    type Cell = { opening: number; in: number; out: number; sold: number };
    const perBatch = new Map<string, Cell>();
    const cell = (batchId: string) => {
      let row = perBatch.get(batchId);
      if (!row) perBatch.set(batchId, (row = { opening: 0, in: 0, out: 0, sold: 0 }));
      return row;
    };
    for (const row of before) cell(row.batchId).opening += Number(row._sum.quantity ?? 0);
    for (const row of during) {
      const column = COLUMN[row.kind as Kind];
      if (column) cell(row.batchId)[column] += Math.abs(Number(row._sum.quantity ?? 0));
    }

    const batches = await this.db.lubBayBatch.findMany({
      where: { id: { in: [...perBatch.keys()] } },
      select: {
        id: true, expirationDate: true, unitCost: true, item: itemRef,
        receiptLine: {
          select: { lotNumber: true, factor: true, itemUnit: unitRef, receipt: { select: { receiptNo: true } } },
        },
      },
    });

    const items = new Map<string, {
      item: ReturnType<typeof presentItem>; unit: { id: string; code: string; name: string }; factor: number; opening: number; in: number; out: number; sold: number; closing: number;
      valuation: number; hasCost: boolean;
      batches: Array<{ id: string; receiptNo: string; lotNumber: string | null; expirationDate: string | null; unitCost: number | null; closing: number }>;
    }>();
    for (const batch of batches) {
      const c = perBatch.get(batch.id)!;
      const closing = c.opening + c.in - c.out - c.sold;
      const unitCost = batch.unitCost === null ? null : Number(batch.unitCost);
      const line = batch.receiptLine;
      // Keyed by unit and its size then: a carton resized later is a row of its own.
      const key = `${line.itemUnit.id}:${line.factor}`;
      const entry = items.get(key) ?? {
        item: presentItem(batch.item), unit: line.itemUnit.unit, factor: line.factor, opening: 0, in: 0, out: 0, sold: 0, closing: 0, valuation: 0, hasCost: true, batches: [],
      };
      entry.opening += c.opening; entry.in += c.in; entry.out += c.out; entry.sold += c.sold; entry.closing += closing;
      if (closing > 0) {
        if (unitCost === null) entry.hasCost = false;
        else entry.valuation += closing * unitCost;
        entry.batches.push({
          id: batch.id, receiptNo: batch.receiptLine.receipt.receiptNo, lotNumber: batch.receiptLine.lotNumber,
          expirationDate: day(batch.expirationDate), unitCost, closing: round(closing),
        });
      }
      items.set(key, entry);
    }

    const rows = [...items.values()]
      .map((entry) => ({
        ...entry,
        key: `${entry.item.id}:${entry.unit.id}:${entry.factor}`,
        opening: round(entry.opening), in: round(entry.in), out: round(entry.out), sold: round(entry.sold),
        closing: round(entry.closing), valuation: round(entry.valuation),
        nextExpiry: entry.batches.map((b) => b.expirationDate).filter((d): d is string => Boolean(d)).sort()[0] ?? null,
        batches: entry.batches.sort((a, b) => (a.expirationDate ?? "9999").localeCompare(b.expirationDate ?? "9999")),
      }))
      // Nothing to say: no stock at the start, none moved, none left.
      .filter((row) => row.opening || row.in || row.out || row.sold || row.closing)
      .sort((a, b) => a.item.path.join(" › ").localeCompare(b.item.path.join(" › ")) || b.factor - a.factor);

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
