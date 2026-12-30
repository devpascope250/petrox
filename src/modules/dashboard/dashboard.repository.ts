import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { StockRepository } from "../stock/stock.repository.js";
import { CentralStockRepository } from "../central-stock/central-stock.repository.js";

/** One day's sales of one product at one site, both sources added together. */
export interface DailySales {
  /** Fuel (web and POS), the LubBay's products (lubricants, spare parts), or its services (car wash…). */
  source: SalesSource;
  siteId: string;
  itemId: string;
  /** `YYYY-MM-DD`, a business day. */
  day: string;
  quantity: number;
  amount: number;
  count: number;
}

export type SalesSource = "fuel" | "bay" | "service";

/**
 * Rwanda keeps UTC+2 all year. POS sales are stored in UTC and counted on the
 * business day they were confirmed; fuel sales already carry their working day.
 */
export const BUSINESS_UTC_OFFSET = "+02:00";

export class DashboardRepository {
  constructor(private db: PrismaClient) {}

  /**
   * Sales from both sources between two business days (inclusive), summed by
   * site, product and day: fuel sales recorded on the web (`FuelSale`, whose
   * product is the tank it was drawn from) and confirmed POS sales
   * (`GeneralTransaction`), and LubBay sales (`LubBaySale`, every one not
   * cancelled, by the line's product, quantity as recorded; a service line
   * is a service). `count` is the
   * number of sales: a bay sale of three products counts once per product here.
   */
  async dailySales(startDay: string, endDay: string, siteId?: string): Promise<DailySales[]> {
    const fuelSite = siteId ? Prisma.sql`AND s.siteId = ${siteId}` : Prisma.empty;
    const posSite = siteId ? Prisma.sql`AND g.siteId = ${siteId}` : Prisma.empty;
    const baySite = siteId ? Prisma.sql`AND b.siteId = ${siteId}` : Prisma.empty;
    const rows = await this.db.$queryRaw<Array<{
      source: SalesSource; siteId: string; itemId: string; day: Date | string; quantity: Prisma.Decimal; amount: Prisma.Decimal; count: bigint;
    }>>`
      SELECT source, siteId, itemId, day, SUM(quantity) AS quantity, SUM(amount) AS amount, COUNT(DISTINCT saleId) AS count
      FROM (
        SELECT 'fuel' AS source, s.id AS saleId, s.siteId AS siteId, c.itemId AS itemId, s.dateOn AS day, s.quantity AS quantity, s.amount AS amount
        FROM FuelSale s
        -- A POS sale is also written as a fuel sale; it is counted below, from the POS side.
        JOIN CuveTransaction ct ON ct.saleId = s.id AND ct.generalTransactionId IS NULL
        JOIN TblCuve c ON c.id = ct.cuveId
        WHERE s.dateOn BETWEEN ${startDay} AND ${endDay} ${fuelSite}
        UNION ALL
        SELECT 'fuel', g.id, g.siteId, g.itemId, DATE(CONVERT_TZ(g.confirmedAt, '+00:00', ${BUSINESS_UTC_OFFSET})), g.quantity, g.amount
        FROM GeneralTransaction g
        WHERE g.status = 'confirmed'
          AND g.confirmedAt >= CONVERT_TZ(${startDay}, ${BUSINESS_UTC_OFFSET}, '+00:00')
          AND g.confirmedAt < CONVERT_TZ(DATE_ADD(${endDay}, INTERVAL 1 DAY), ${BUSINESS_UTC_OFFSET}, '+00:00')
          ${posSite}
        UNION ALL
        SELECT IF(i.isService, 'service', 'bay'), b.id, b.siteId, l.itemId, b.saleDate, l.quantity, l.total
        FROM LubBaySale b JOIN LubBaySaleLine l ON l.saleId = b.id JOIN Item i ON i.id = l.itemId
        WHERE b.status <> 'cancelled' AND b.saleDate BETWEEN ${startDay} AND ${endDay} ${baySite}
      ) sales
      GROUP BY source, siteId, itemId, day
    `;
    return rows.map((row) => ({
      source: row.source,
      siteId: row.siteId,
      itemId: row.itemId,
      day: typeof row.day === "string" ? row.day.slice(0, 10) : row.day.toISOString().slice(0, 10),
      quantity: Number(row.quantity),
      amount: Number(row.amount),
      count: Number(row.count),
    }));
  }

  /**
   * Bay sales per site and day, each sale once however many lines it holds:
   * all of them, those selling a product, those selling a service.
   */
  async baySaleCounts(startDay: string, endDay: string, siteId?: string) {
    const site = siteId ? Prisma.sql`AND b.siteId = ${siteId}` : Prisma.empty;
    const rows = await this.db.$queryRaw<Array<{ siteId: string; day: Date | string; all: bigint; bay: bigint; service: bigint }>>`
      SELECT b.siteId, b.saleDate AS day, COUNT(DISTINCT b.id) AS \`all\`,
        COUNT(DISTINCT IF(i.isService, NULL, b.id)) AS bay, COUNT(DISTINCT IF(i.isService, b.id, NULL)) AS service
      FROM LubBaySale b JOIN LubBaySaleLine l ON l.saleId = b.id JOIN Item i ON i.id = l.itemId
      WHERE b.status <> 'cancelled' AND b.saleDate BETWEEN ${startDay} AND ${endDay} ${site}
      GROUP BY b.siteId, b.saleDate
    `;
    return rows.map((row) => ({
      siteId: row.siteId, day: typeof row.day === "string" ? row.day.slice(0, 10) : row.day.toISOString().slice(0, 10),
      count: Number(row.all), bay: Number(row.bay), service: Number(row.service),
    }));
  }

  /** Active sites — or just the one a site's staff work at. */
  sites(siteId?: string) {
    return this.db.tblSite.findMany({
      where: { status: "active", ...(siteId ? { id: siteId } : {}) },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
  }

  /**
   * The supply chain over a period, in one round of aggregates: what was
   * ordered, what arrived, what it cost in loss or gain, and what is still
   * waiting to be cleared.
   *
   * Each figure is counted on the date that step happened — an order on its
   * order date, a cargo on the date it was offloaded, a receipt on the day it
   * was written — rather than all of them on `createdAt`, so a cargo entered
   * late lands in the period it belongs to.
   */
  async supplyChain(start: Date, endExclusive: Date) {
    const period = { gte: start, lt: endExclusive };
    const [orders, cargo, receipts, trips, awaiting, held, network] = await Promise.all([
      this.db.order.aggregate({ where: { orderDate: period }, _count: true, _sum: { quantity: true } }),
      /*
       * A cancelled cargo never arrived, and a returned or replaced one went
       * back to the supplier — none of them is volume this company offloaded.
       * A replacement counts as itself, on its own arrival date.
       */
      this.db.cargo.aggregate({
        where: { receivedDate: period, status: { notIn: ["cancelled", "returned", "replaced"] } },
        _count: true,
        _sum: { quantityInLitre: true, quantityInKg: true },
      }),
      this.db.centralStock.aggregate({
        where: { createdAt: period },
        _count: true,
        _sum: { quantityAt20C: true, ambQuantity: true, lossQty: true, gainQty: true },
      }),
      this.db.nomination.count({ where: { createdAt: period } }),
      // Not period-bound: a clearance waiting for approval is waiting now.
      this.db.clearanceRequest.aggregate({
        where: { clearanceStatus: "awaiting", paymentDocUrl: null },
        _count: true,
        _sum: { amount: true },
      }),
      this.db.stockClearance.aggregate({ where: { status: "uncleared" }, _sum: { quantity: true } }),
      Promise.all([
        this.db.supplier.count({ where: { status: "active" } }),
        this.db.transporter.count({ where: { status: "active" } }),
        this.db.driver.count({ where: { status: "active" } }),
        this.db.vehicle.count({ where: { status: "active" } }),
        // `Deport.status` is free text rather than the usual enum, so every
        // depot is counted rather than guessing at which words mean active.
        this.db.deport.count(),
      ]),
    ]);
    const [suppliers, transporters, drivers, vehicles, deports] = network;
    return { orders, cargo, receipts, trips, awaiting, held, network: { suppliers, transporters, drivers, vehicles, deports } };
  }

  /**
   * The supply chain as it stands now, whatever the period: stock abroad,
   * stock at central, receipts still holding stock, trips not finished and
   * trucks on the road. Read through the Stock and Central stock reports
   * themselves, so the dashboard cannot disagree with those pages.
   */
  async supplyChainNow() {
    const [foreign, central, stages, t1s] = await Promise.all([
      // Unfinished cargo, every date: the Stock page with no dates and its default filter.
      new StockRepository(this.db).list({ startDate: new Date("2000-01-01T00:00:00Z"), endDate: new Date(), progress: "unfinished" }),
      new CentralStockRepository(this.db).list({ availability: "available" }),
      // Each trip's furthest stage reached.
      this.db.$queryRaw<Array<{ status: string | null; n: bigint }>>`
        SELECT s.status, COUNT(*) AS n FROM (
          SELECT n.id, MAX(st.level) AS lvl FROM Nomination n
          LEFT JOIN NominationTimeLine t ON t.nominationId = n.id
          LEFT JOIN NominationTimeLineStatus st ON st.id = t.timeLineStatusId
          GROUP BY n.id) f
        LEFT JOIN NominationTimeLineStatus s ON s.level = f.lvl
        GROUP BY s.status`,
      // T1s still standing (no cancelled customs check) that no central receipt names yet.
      this.db.t1Validation.findMany({
        where: { centralStocks: { none: {} }, extraValidations: { none: { status: "cancelled" } } },
        select: { nominationId: true, quantityAt20C: true },
      }),
    ]);
    const byItem = <T extends { item: { name: string } }>(groups: T[], value: (g: T) => number) =>
      groups.map((g) => ({ item: g.item.name, quantity: Math.round(value(g) * 100) / 100 })).filter((r) => r.quantity > 0);
    const sum = (rows: Array<{ quantity: number }>) => Math.round(rows.reduce((t, r) => t + r.quantity, 0) * 100) / 100;

    const foreignItems = byItem(foreign, (g) => g.summary.remainingQuantity);
    const batches = foreign.reduce((n, g) => n + g.stocks.filter((s) => s.status !== "closed" && s.status !== "cancelled" && s.status !== "returned" && s.remainingQuantity > 0).length, 0);
    const centralItems = byItem(central, (g) => g.summary.remainingQuantity);

    const stageCount = Object.fromEntries(stages.map((r) => [r.status ?? "none", Number(r.n)]));
    const unfinished = Object.entries(stageCount).filter(([s]) => s !== "stockReceived").reduce((n, [, c]) => n + c, 0);
    const trips = new Set(t1s.map((t) => t.nominationId));

    return {
      foreignStock: { quantity: sum(foreignItems), byItem: foreignItems, batches },
      centralStock: {
        quantity: sum(centralItems), byItem: centralItems,
        cleared: Math.round(central.reduce((t, g) => t + g.summary.clearedQuantity, 0) * 100) / 100,
        uncleared: Math.round(central.reduce((t, g) => t + g.summary.unclearedQuantity, 0) * 100) / 100,
        receipts: central.reduce((n, g) => n + g.stocks.length, 0),
      },
      nominations: { unfinished, byStage: stageCount },
      inTransit: { trips: trips.size, t1s: t1s.length, quantityAt20C: Math.round(t1s.reduce((t, v) => t + Number(v.quantityAt20C ?? 0), 0) * 100) / 100 },
    };
  }

  items(ids: string[]) {
    return this.db.item.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, baseUnit: { select: { code: true } } },
    });
  }
}
