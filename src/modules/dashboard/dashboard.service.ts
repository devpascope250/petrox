import type { Prisma } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser, seesEverySite } from "../../shared/auth/context-user.js";
import { forbidden } from "../../utils/errors.js";
import { BUSINESS_UTC_OFFSET, DashboardRepository, type DailySales, type SalesSource } from "./dashboard.repository.js";
import type { DashboardQuery } from "./dashboard.schema.js";

const OFFSET_MS = 2 * 60 * 60_000;

/** `YYYY-MM-DD` moved by a number of days. */
export function addDays(day: string, by: number) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + by);
  return date.toISOString().slice(0, 10);
}

/** The business day it is now, in Rwanda. */
export function businessToday(now = new Date()) {
  return new Date(now.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/** Percentage change, one decimal; `null` when there is nothing to compare with. */
const change = (current: number, previous: number) =>
  previous === 0 ? null : Math.round(((current - previous) / previous) * 1000) / 10;
const round2 = (value: number) => Math.round(value * 100) / 100;

interface Totals { amount: number; quantity: number; count: number }
const empty = (): Totals => ({ amount: 0, quantity: 0, count: 0 });
/**
 * Money adds up across everything; quantity only across fuel (litres) unless
 * `anyUnit` — a product's own rows share its unit. A bay sale is counted from
 * the bay's own sale count, not per product (see `withBayCounts`).
 */
function add(totals: Totals, row: DailySales, anyUnit = false) {
  totals.amount += row.amount;
  if (anyUnit || row.source === "fuel") totals.quantity += row.quantity;
  if (anyUnit || row.source === "fuel") totals.count += row.count;
}

const SOURCES: Array<{ source: SalesSource; label: string }> = [
  { source: "fuel", label: "Fuel" },
  { source: "bay", label: "Lubricants & spare parts" },
  { source: "service", label: "Services" },
];
const sum = (rows: DailySales[]) => rows.reduce((totals, row) => (add(totals, row), totals), empty());
const tidy = ({ amount, quantity, count }: Totals) => ({ amount: round2(amount), quantity: round2(quantity), count });

/**
 * The multi-site dashboard: sales from the start of the period up to
 * yesterday — today is left out, as it is still being sold — with yesterday
 * and the month so far set against the periods before them.
 */
export class DashboardService {
  constructor(private repo: DashboardRepository) {}

  async summary(query: DashboardQuery, actor: AuthUser, now = new Date()) {
    const siteId = this.scope(actor);
    const today = businessToday(now);
    const yesterday = addDays(today, -1);
    const dayBefore = addDays(yesterday, -1);
    const startDate = query.startDate ?? `${yesterday.slice(0, 4)}-01-01`;
    const monthStart = `${yesterday.slice(0, 7)}-01`;
    // The same days of last month: 1 Sep – 12 Sep against 1 Oct – 12 Oct.
    const previousMonthStart = addDays(monthStart, -1).slice(0, 8) + "01";
    const previousMonthEnd = (() => {
      const sameDay = `${previousMonthStart.slice(0, 8)}${yesterday.slice(8)}`;
      const lastDay = addDays(monthStart, -1);
      return sameDay > lastDay || Number.isNaN(Date.parse(sameDay)) ? lastDay : sameDay;
    })();

    const from = [startDate, previousMonthStart, dayBefore].sort()[0];
    const [rows, bayCounts] = startDate <= yesterday
      ? await Promise.all([this.repo.dailySales(from, yesterday, siteId), this.repo.baySaleCounts(from, yesterday, siteId)])
      : [[], []];
    const between = (start: string, end: string) => rows.filter((row) => row.day >= start && row.day <= end);
    const inPeriod = between(startDate, yesterday);
    /** Bay sales counted once each, between two days, at one site or all. */
    const bayCount = (start: string, end: string, site?: string, kind: "count" | "bay" | "service" = "count") =>
      bayCounts.reduce((n, row) => (row.day >= start && row.day <= end && (!site || row.siteId === site) ? n + row[kind] : n), 0);
    const withBay = (totals: Totals, start: string, end: string, site?: string) => ((totals.count += bayCount(start, end, site)), totals);

    const period = withBay(sum(inPeriod), startDate, yesterday);
    const sellingDays = new Set(inPeriod.map((row) => row.day)).size;
    const yesterdays = withBay(sum(between(yesterday, yesterday)), yesterday, yesterday);
    const daysBefore = sum(between(dayBefore, dayBefore));
    const month = withBay(sum(between(monthStart, yesterday)), monthStart, yesterday);
    const previousMonth = sum(between(previousMonthStart, previousMonthEnd));

    // Products and sites over the period, with yesterday and the month alongside.
    const byKey = (key: "itemId" | "siteId") => {
      const groups = new Map<string, { period: Totals; yesterday: Totals; month: Totals; lastDay: string | null }>();
      // A product's rows share its unit, so its quantity adds up whatever it is.
      const anyUnit = key === "itemId";
      for (const row of inPeriod) {
        const group = groups.get(row[key]) ?? { period: empty(), yesterday: empty(), month: empty(), lastDay: null };
        add(group.period, row, anyUnit);
        if (row.day === yesterday) add(group.yesterday, row, anyUnit);
        if (row.day >= monthStart) add(group.month, row, anyUnit);
        if (!group.lastDay || row.day > group.lastDay) group.lastDay = row.day;
        groups.set(row[key], group);
      }
      return groups;
    };
    const itemGroups = byKey("itemId");
    const siteGroups = byKey("siteId");
    const [items, activeSites] = await Promise.all([this.repo.items([...itemGroups.keys()]), this.repo.sites(siteId)]);
    const share = (amount: number) => (period.amount === 0 ? 0 : Math.round((amount / period.amount) * 1000) / 10);

    const monthly = new Map<string, Totals>();
    for (const row of inPeriod) {
      const totals = monthly.get(row.day.slice(0, 7)) ?? empty();
      add(totals, row);
      monthly.set(row.day.slice(0, 7), totals);
    }
    for (const row of bayCounts) {
      if (row.day < startDate) continue;
      const totals = monthly.get(row.day.slice(0, 7)) ?? empty();
      totals.count += row.count;
      monthly.set(row.day.slice(0, 7), totals);
    }

    // Fuel and the bay side by side, as the old dashboard showed them: what each
    // brought in yesterday, this month, over the period, and its best month.
    const sources = SOURCES.map(({ source, label }) => {
      const own = rows.filter((row) => row.source === source);
      const amount = (start: string, end: string) => round2(own.reduce((n, row) => (row.day >= start && row.day <= end ? n + row.amount : n), 0));
      const count = (start: string, end: string) =>
        source === "fuel" ? own.reduce((n, row) => (row.day >= start && row.day <= end ? n + row.count : n), 0) : bayCount(start, end, undefined, source);
      const months = new Map<string, number>();
      for (const row of own) if (row.day >= startDate) months.set(row.day.slice(0, 7), (months.get(row.day.slice(0, 7)) ?? 0) + row.amount);
      const best = [...months].sort((a, b) => b[1] - a[1])[0];
      const periodAmount = amount(startDate, yesterday);
      return {
        source, label,
        amount: periodAmount, count: count(startDate, yesterday),
        share: period.amount === 0 ? 0 : Math.round((periodAmount / period.amount) * 1000) / 10,
        yesterday: { amount: amount(yesterday, yesterday), count: count(yesterday, yesterday), change: change(amount(yesterday, yesterday), amount(dayBefore, dayBefore)) },
        month: { amount: amount(monthStart, yesterday), count: count(monthStart, yesterday), change: change(amount(monthStart, yesterday), amount(previousMonthStart, previousMonthEnd)) },
        bestMonth: best ? { month: best[0], amount: round2(best[1]) } : null,
      };
    });

    return {
      period: {
        startDate, endDate: yesterday, yesterday, today,
        generatedAt: now.toISOString(), excludesToday: true, utcOffset: BUSINESS_UTC_OFFSET,
        siteId: siteId ?? null,
      },
      summary: {
        ...tidy(period),
        sellingDays,
        averageDailyAmount: sellingDays === 0 ? 0 : round2(period.amount / sellingDays),
        // Litres are fuel's alone, so the price a litre is fuel money over fuel litres.
        averagePrice: period.quantity === 0 ? 0 : round2(sources[0].amount / period.quantity),
        activeSites: activeSites.length,
        sources,
        yesterday: { ...tidy(yesterdays), previousDayAmount: round2(daysBefore.amount), change: change(yesterdays.amount, daysBefore.amount) },
        month: {
          month: monthStart.slice(0, 7), ...tidy(month),
          previousPeriod: { startDate: previousMonthStart, endDate: previousMonthEnd, amount: round2(previousMonth.amount) },
          change: change(month.amount, previousMonth.amount),
        },
      },
      items: items
        .map((item) => {
          const group = itemGroups.get(item.id)!;
          return {
            item: { id: item.id, name: item.name, unit: item.baseUnit?.code ?? null },
            source: inPeriod.find((row) => row.itemId === item.id)!.source,
            ...tidy(group.period),
            share: share(group.period.amount),
            averagePrice: group.period.quantity === 0 ? 0 : round2(group.period.amount / group.period.quantity),
            yesterdayAmount: round2(group.yesterday.amount),
            monthAmount: round2(group.month.amount),
          };
        })
        .sort((a, b) => b.amount - a.amount),
      // Every active site, even one with no sales yet, so a quiet site shows up.
      sites: activeSites
        .map((site) => {
          const group = siteGroups.get(site.id);
          const totals = group?.period ?? empty();
          return {
            site,
            ...tidy({ ...totals, count: totals.count + bayCount(startDate, yesterday, site.id) }),
            share: share(group?.period.amount ?? 0),
            yesterdayAmount: round2(group?.yesterday.amount ?? 0),
            monthAmount: round2(group?.month.amount ?? 0),
            lastSaleDay: group?.lastDay ?? null,
          };
        })
        .sort((a, b) => b.amount - a.amount),
      monthly: [...monthly.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([monthKey, totals]) => ({ month: monthKey, ...tidy(totals) })),
    };
  }

  /**
   * The supply chain over the same period the dashboard uses: ordering,
   * arrival, what the trip cost in loss or gain, and what is still waiting to
   * be cleared.
   *
   * Company-wide, unlike the sales figures above — a depot's orders and a
   * transporter's trips belong to no single site, so this is not scoped by
   * one. The route decides who may ask.
   */
  async supplyChain(query: DashboardQuery, now = new Date()) {
    const today = businessToday(now);
    const yesterday = addDays(today, -1);
    const startDate = query.startDate ?? `${yesterday.slice(0, 4)}-01-01`;
    // Business days, so the boundaries are Rwandan midnights, not UTC ones.
    const at = (day: string) => new Date(`${day}T00:00:00.000${BUSINESS_UTC_OFFSET}`);
    const [figures, current] = await Promise.all([
      this.repo.supplyChain(at(startDate), at(addDays(yesterday, 1))),
      this.repo.supplyChainNow(),
    ]);

    const number = (value: Prisma.Decimal | number | null | undefined) => round2(Number(value ?? 0));
    const loss = number(figures.receipts._sum.lossQty);
    const gain = number(figures.receipts._sum.gainQty);

    return {
      period: {
        startDate, endDate: yesterday, yesterday, today,
        generatedAt: now.toISOString(), excludesToday: true, utcOffset: BUSINESS_UTC_OFFSET,
      },
      orders: { count: figures.orders._count, quantity: number(figures.orders._sum.quantity) },
      cargo: {
        count: figures.cargo._count,
        litres: number(figures.cargo._sum.quantityInLitre),
        kg: number(figures.cargo._sum.quantityInKg),
      },
      offloaded: {
        receipts: figures.receipts._count,
        quantityAt20C: number(figures.receipts._sum.quantityAt20C),
        ambQuantity: number(figures.receipts._sum.ambQuantity),
      },
      trips: figures.trips,
      tolerance: { loss, gain, net: round2(gain - loss) },
      /** What is waiting on somebody, as of now rather than over the period. */
      clearance: {
        awaiting: figures.awaiting._count,
        taxes: number(figures.awaiting._sum.amount),
        unclearedQuantity: number(figures.held._sum.quantity),
      },
      network: figures.network,
      /** As it stands now, not over the period: see `DashboardRepository.supplyChainNow`. */
      now: current,
    };
  }

  /** Everything for a super administrator; their own site for site staff. */
  private scope(actor: AuthUser) {
    if (seesEverySite(actor)) return undefined;
    if (!isSiteBound(actor) || !actor.siteId) {
      throw forbidden("The dashboard is for super administrators and site staff assigned to a site");
    }
    return actor.siteId;
  }
}
