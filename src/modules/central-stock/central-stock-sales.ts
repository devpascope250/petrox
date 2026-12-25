import { RIG_SNAPSHOT_SELECT, overlayRig } from "../../shared/trips/rig-snapshot.js";
import { z } from "zod";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/pagination.js";
import { sortedBy } from "../../shared/pagination/sorting.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/primitives.js";
import { movementAction, movementContextSelect, type MovementAction } from "./movement-action.js";

/** What can leave central stock, as Central Stock Sales filters it. */
export const OUT_ACTIONS = ["stockOut", "transferOut", "reExported", "lent", "loanRepaid", "soldOut", "reconciledOut"] as const satisfies readonly MovementAction[];
type OutAction = (typeof OUT_ACTIONS)[number];

export const centralStockSalesQuerySchema = pagedDatesQuerySchema.extend({
  action: z.enum(OUT_ACTIONS).optional(),
  itemId: uuidSchema.optional(),
  depotId: uuidSchema.optional(),
  siteId: uuidSchema.optional(),
  clientId: uuidSchema.optional(),
  supplierId: uuidSchema.optional(),
  centralStockId: uuidSchema.optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});
export type CentralStockSalesQuery = z.infer<typeof centralStockSalesQuerySchema>;

const B2B: Partial<Record<OutAction, "transfer" | "reExport" | "lend" | "repay">> = {
  transferOut: "transfer", reExported: "reExport", lent: "lend", loanRepaid: "repay",
};

const person = { select: { id: true, firstName: true, lastName: true } } as const;
const rowSelect = {
  id: true, type: true, quantity: true, note: true, supportingDocUrl: true, createdAt: true, enteredAt: true,
  user: person,
  centralStock: {
    select: {
      id: true, receiptNumber: true, receiptType: true,
      item: { select: { id: true, name: true, baseUnit: { select: { code: true } } } },
      deport: { select: { id: true, name: true } },
      supplier: { select: { name: true } },
    },
  },
  draw: {
    select: {
      id: true, orderType: true, unitPrice: true, totalPrice: true, status: true,
      site: { select: { id: true, name: true } },
      requisitionLine: { select: { requisition: { select: { id: true, requisitionNo: true } } } },
      loadedOrders: {
        take: 1,
        select: {
          loadingOrder: {
            select: {
              id: true,
              ...RIG_SNAPSHOT_SELECT, dVehicle: { select: { vechile: { select: { platNumber: true, trailerNumber: true } }, driver: { select: { names: true, phone: true } } } },
            },
          },
        },
      },
      b2bOrderLine: {
        select: {
          unitPrice: true,
          order: {
            select: {
              id: true, type: true, orderNo: true, documentNo: true, currencyCode: true, truckPlate: true, trailerPlate: true, driverName: true,
              client: { select: { id: true, name: true } }, supplier: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.StockTransactionSelect;
type Row = Prisma.StockTransactionGetPayload<{ select: typeof rowSelect }>;

/**
 * Central Stock Sales: everything that left central stock — stock out to a
 * site (loading orders), B2B transfers, re-exports, loans and repayments,
 * other draws and reconciliations out — one row per ledger movement, with its
 * document, where it went, the truck and the price where the document has one.
 */
export class CentralStockSales {
  constructor(private readonly db: PrismaClient) {}

  private where(query: CentralStockSalesQuery): Prisma.StockTransactionWhereInput {
    const and: Prisma.StockTransactionWhereInput[] = [{ type: { in: ["saleOut", "reconcilliationOut"] } }];
    if (query.startDate || query.endDate) and.push({ createdAt: { ...(query.startDate && { gte: query.startDate }), ...(query.endDate && { lte: query.endDate }) } });
    const a = query.action;
    if (a === "reconciledOut") and.push({ type: "reconcilliationOut" });
    else if (a === "stockOut") and.push({ type: "saleOut", draw: { is: { b2bOrderLineId: null } } });
    else if (a === "soldOut") and.push({ type: "saleOut", drawId: null });
    else if (a) and.push({ type: "saleOut", draw: { is: { b2bOrderLine: { is: { order: { type: B2B[a]! } } } } } });
    if (query.itemId) and.push({ centralStock: { itemId: query.itemId } });
    if (query.depotId) and.push({ centralStock: { deportId: query.depotId } });
    if (query.centralStockId) and.push({ centralStockId: query.centralStockId });
    if (query.siteId) and.push({ draw: { is: { siteId: query.siteId } } });
    if (query.clientId) and.push({ draw: { is: { b2bOrderLine: { is: { order: { clientId: query.clientId } } } } } });
    if (query.supplierId) and.push({ draw: { is: { b2bOrderLine: { is: { order: { supplierId: query.supplierId } } } } } });
    if (query.search) {
      const s = query.search;
      and.push({ OR: [
        { note: { contains: s } },
        { centralStock: { receiptNumber: { contains: s } } },
        { centralStock: { item: { name: { contains: s } } } },
        { draw: { is: { site: { name: { contains: s } } } } },
        { draw: { is: { requisitionLine: { is: { requisition: { requisitionNo: { contains: s } } } } } } },
        { draw: { is: { b2bOrderLine: { is: { order: { OR: [
          { orderNo: { contains: s } }, { documentNo: { contains: s } }, { truckPlate: { contains: s } },
          { client: { name: { contains: s } } }, { supplier: { name: { contains: s } } },
        ] } } } } } },
        { draw: { is: { loadedOrders: { some: { loadingOrder: { dVehicle: { vechile: { platNumber: { contains: s } } } } } } } } },
        { draw: { is: { loadedOrders: { some: { loadingOrder: { rigPlate: { contains: s } } } } } } },
      ] });
    }
    return { AND: and };
  }

  private present(row: Row) {
    const { action, actionLabel, actionDetail } = movementAction(row.type, row);
    const quantity = Number(row.quantity);
    const order = row.draw?.b2bOrderLine?.order ?? null;
    const loading = row.draw?.loadedOrders[0]?.loadingOrder ?? null;
    const requisition = row.draw?.requisitionLine?.requisition ?? null;
    // A price only where the document has one: the B2B line's, else the draw's (zero means none).
    const b2bPrice = row.draw?.b2bOrderLine?.unitPrice;
    const drawPrice = row.draw && Number(row.draw.unitPrice) > 0 ? Number(row.draw.unitPrice) : null;
    const unitPrice = b2bPrice != null ? Number(b2bPrice) : drawPrice;
    const vehicle = loading?.dVehicle?.vechile;
    return {
      id: row.id, at: row.createdAt, enteredAt: row.enteredAt, action, actionLabel, actionDetail,
      quantity, unit: row.centralStock.item.baseUnit?.code ?? "L",
      item: { id: row.centralStock.item.id, name: row.centralStock.item.name },
      batch: { id: row.centralStock.id, receiptNumber: row.centralStock.receiptNumber, supplier: row.centralStock.supplier?.name ?? null },
      depot: row.centralStock.deport,
      // Where it went.
      to: order
        ? { kind: order.client ? ("client" as const) : ("supplier" as const), id: (order.client ?? order.supplier)?.id ?? null, name: (order.client ?? order.supplier)?.name ?? null }
        : row.draw?.site ? { kind: "site" as const, id: row.draw.site.id, name: row.draw.site.name } : null,
      document: order
        ? { type: "b2b" as const, id: order.id, no: order.orderNo, extra: order.documentNo }
        : requisition ? { type: "requisition" as const, id: requisition.id, no: requisition.requisitionNo, extra: null }
        : null,
      loadingOrderId: loading?.id ?? null,
      truck: order?.truckPlate ? [order.truckPlate, order.trailerPlate].filter(Boolean).join("/") : vehicle ? [vehicle.platNumber, vehicle.trailerNumber].filter(Boolean).join("/") : null,
      driver: order?.driverName ?? loading?.dVehicle?.driver?.names ?? null,
      unitPrice, currency: order ? order.currencyCode ?? null : unitPrice === null ? null : "RWF",
      amount: unitPrice === null ? null : Math.round(quantity * unitPrice * 100) / 100,
      note: row.note, supportingDocUrl: row.supportingDocUrl, by: row.user,
    };
  }

  async list(query: CentralStockSalesQuery) {
    const where = this.where(query);
    const [rows, total, all] = await this.db.$transaction([
      this.db.stockTransaction.findMany({ where, ...paginationArgs(query), orderBy: sortedBy("StockTransaction", query, [{ createdAt: "desc" }, { id: "desc" }]), select: rowSelect }),
      this.db.stockTransaction.count({ where }),
      // Totals over everything filtered, not just the page.
      this.db.stockTransaction.findMany({ where, select: { type: true, quantity: true, draw: movementContextSelect.draw, centralStock: { select: { ...movementContextSelect.centralStock.select, item: { select: { id: true, name: true } } } } } }),
    ]);
    // Each trip as it was raised, not today's truck — see rig-snapshot.ts.
    overlayRig(rows);
    const byItem = new Map<string, { item: string; quantity: number; count: number }>();
    const byAction = new Map<string, { action: string; label: string; quantity: number; count: number }>();
    for (const r of all) {
      const q = Number(r.quantity);
      const it = byItem.get(r.centralStock.item.id) ?? { item: r.centralStock.item.name, quantity: 0, count: 0 };
      it.quantity += q; it.count += 1; byItem.set(r.centralStock.item.id, it);
      const { action, actionLabel } = movementAction(r.type, r);
      const ac = byAction.get(action) ?? { action, label: actionLabel, quantity: 0, count: 0 };
      ac.quantity += q; ac.count += 1; byAction.set(action, ac);
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    return {
      ...paginatedData(rows.map((row) => this.present(row)), total, query),
      totals: {
        quantity: round(all.reduce((t, r) => t + Number(r.quantity), 0)),
        count: all.length,
        byItem: [...byItem.values()].map((v) => ({ ...v, quantity: round(v.quantity) })).sort((a, b) => b.quantity - a.quantity),
        byAction: [...byAction.values()].map((v) => ({ ...v, quantity: round(v.quantity) })).sort((a, b) => b.quantity - a.quantity),
      },
    };
  }

  /** The filters' choices: products, depots, sites, B2B clients and suppliers that appear on outflows. */
  async filters() {
    const [items, depots, sites, clients, suppliers] = await Promise.all([
      this.db.item.findMany({ where: { centralStocks: { some: { transactions: { some: { type: { in: ["saleOut", "reconcilliationOut"] } } } } } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.deport.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.tblSite.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.b2BClient.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.supplier.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    return { actions: OUT_ACTIONS, items, depots, sites, clients, suppliers };
  }
}
