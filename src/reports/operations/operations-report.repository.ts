import { sortedBy, sortRowsBy } from "../../shared/pagination/sorting.js";
import { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { presentFees, reportFeeSelect, sumFeeTotals } from "../../modules/fees/fee.repository.js";
import {
  DepotStockMovementReportQuery,
  invoiceStatuses,
  ProcurementOrderReportQuery,
  procurementOrderStatuses,
} from "./operations-report.schema.js";

const num = (value: Prisma.Decimal | null | undefined) => Number(value ?? 0);
const round = (value: number) => Math.round(value * 100) / 100;
const distinct = <T>(values: T[]) => Array.from(new Set(values));

type ProcurementOrderStatus = (typeof procurementOrderStatuses)[number];
type InvoiceStatus = (typeof invoiceStatuses)[number];
type Invoice = { id: string; quantity: Prisma.Decimal; unitPrice: Prisma.Decimal; amount?: Prisma.Decimal; currencyCode: string };

/**
 * Quantity-weighted unit price across invoices. Only meaningful when every
 * invoice shares one currency; otherwise the price is null and the currency
 * is reported as "mixed".
 */
function pricing(invoices: Invoice[]) {
  const currencies = distinct(invoices.map((invoice) => invoice.currencyCode));
  const quantity = invoices.reduce((sum, invoice) => sum + num(invoice.quantity), 0);
  const currency = currencies.length > 1 ? "mixed" : currencies[0] ?? null;
  const unitPrice = currencies.length === 1 && quantity > 0
    ? round(invoices.reduce((sum, invoice) => sum + num(invoice.unitPrice) * num(invoice.quantity), 0) / quantity)
    : null;
  return { currency, unitPrice, quantity };
}

type Movement = {
  received: number; issuedToPss: number; issuedToB2b: number; saleOut: number; lossGain: number;
  /**
   * What landing the receipts received in this period cost, grouped by
   * currency, and how many charges that was. Attributed to the period the
   * stock was received in, since that is when the cost was incurred — and
   * counted once per receipt, not once per movement of it.
   */
  landingFeeTotals: Record<string, number>; landingFeeCount: number;
};
const emptyMovement = (): Movement => ({
  received: 0, issuedToPss: 0, issuedToB2b: 0, saleOut: 0, lossGain: 0,
  landingFeeTotals: {}, landingFeeCount: 0,
});
const signed = (type: string, quantity: number) =>
  type === "received" || type === "reconcilliationIn" ? quantity : -quantity;

export class OperationsReportRepository {
  constructor(private db: PrismaClient) {}

  /**
   * International / local procurement and import orders: one row per order,
   * with loading, vessel and pricing details rolled up from its cargos and
   * their supplier invoices. Cancelled cargos are ignored.
   */
  async procurementOrders(query: ProcurementOrderReportQuery) {
    const where: Prisma.OrderWhereInput = {
      orderDate: { gte: query.startDate, lte: query.endDate },
      ...(query.supplierId && { supplierId: query.supplierId }),
      ...(query.orderPlanId && { orderPlanId: query.orderPlanId }),
      ...(query.itemId && { itemId: query.itemId }),
      ...(query.orderCode && { orderCode: { contains: query.orderCode } }),
      ...(query.deportId && { cargos: { some: { deportId: query.deportId } } }),
    };
    return this.db.$transaction(
      async (tx) => {
        const [orders, total, ordered, received, invoiced, refunded] = await Promise.all([
          tx.order.findMany({
            where,
            ...paginationArgs(query),
            orderBy: sortedBy("Order", query, [{ orderDate: "desc" }, { id: "desc" }]),
            select: {
              id: true,
              orderCode: true,
              orderDate: true,
              quantity: true,
              supplier: { select: { id: true, name: true } },
              item: { select: { id: true, name: true } },
              plan: { select: { id: true, name: true } },
              cargos: {
                where: { status: { not: "cancelled" } },
                orderBy: { receivedDate: "asc" },
                select: {
                  id: true,
                  vesselName: true,
                  blRef: true,
                  tansisRef: true,
                  outurnRef: true,
                  receivedDate: true,
                  quantityInKg: true,
                  quantityInLitre: true,
                  status: true,
                  deport: { select: { id: true, name: true, location: true, type: true } },
                  cargoInvoices: {
                    select: { id: true, invoiceReference: true, quantity: true, unitPrice: true, amount: true, currencyCode: true },
                  },
                  /*
                   * What became of the shipment. The supplier's invoice is not
                   * withdrawn when goods go back — it is refunded — so the
                   * report shows invoiced and refunded, and the net of the
                   * two, rather than quietly dropping the invoice.
                   */
                  returns: {
                    orderBy: { createdAt: "desc" },
                    select: {
                      id: true, kind: true, reason: true, refundAmount: true,
                      currencyCode: true, createdAt: true,
                      replacementCargo: { select: { id: true, blRef: true, vesselName: true } },
                    },
                  },
                },
              },
            },
          }),
          tx.order.count({ where }),
          tx.order.aggregate({ where, _sum: { quantity: true } }),
          tx.cargo.aggregate({ where: { order: where, status: "approved" }, _sum: { quantityInLitre: true } }),
          tx.cargoInvoice.groupBy({
            by: ["currencyCode"],
            where: { cargo: { order: where, status: { not: "cancelled" } } },
            orderBy: { currencyCode: "asc" },
            _count: true,
            _sum: { quantity: true, amount: true },
          }),
          // Refunds agreed for shipments that went back, by currency.
          tx.cargoReturn.groupBy({
            by: ["currencyCode"],
            where: { cargo: { order: where }, refundAmount: { not: null } },
            orderBy: { currencyCode: "asc" },
            _count: true,
            _sum: { refundAmount: true },
          }),
        ]);

        const items = orders.map(({ cargos, plan, ...order }) => {
          // Shipments that went back, and what the supplier owes for them.
          const returns = cargos.flatMap((cargo) => cargo.returns);
          const refundedAmount = round(returns.reduce(
            (sum, row) => sum + num(row.refundAmount), 0));
          const volumeOrdered = num(order.quantity);
          const receivedVolume = cargos
            .filter((cargo) => cargo.status === "approved")
            .reduce((sum, cargo) => sum + num(cargo.quantityInLitre), 0);
          const orderStatus: ProcurementOrderStatus = cargos.length === 0
            ? "ordered"
            : volumeOrdered > 0 && receivedVolume >= volumeOrdered
              ? "received"
              : receivedVolume > 0 ? "partiallyReceived" : "inTransit";

          const invoices = cargos.flatMap((cargo) => cargo.cargoInvoices);
          const { currency, unitPrice, quantity: invoicedVolume } = pricing(invoices);
          const invoiceStatus: InvoiceStatus = invoices.length === 0
            ? "notInvoiced"
            : invoicedVolume >= volumeOrdered ? "invoiced" : "partiallyInvoiced";

          return {
            id: order.id,
            orderId: order.orderCode,
            orderDate: order.orderDate,
            supplier: order.supplier,
            product: order.item,
            orderPlan: plan,
            loadingLocation: distinct(cargos.map((cargo) => cargo.deport.name)).join(", ") || null,
            vesselBlRef: cargos.map((cargo) => `${cargo.vesselName} / ${cargo.blRef}`).join(", ") || null,
            volumeOrdered,
            receivedVolume: round(receivedVolume),
            unitPrice,
            currency,
            totalValue: unitPrice === null ? null : round(volumeOrdered * unitPrice),
            invoicedAmount: currency && currency !== "mixed"
              ? round(invoices.reduce((sum, invoice) => sum + num(invoice.amount), 0))
              : null,
            /*
             * What went back and what is owed for it, beside the invoiced
             * figure rather than subtracted from it: both numbers are true,
             * and which one a reader wants depends on the question.
             */
            refundedAmount,
            netInvoicedAmount: currency && currency !== "mixed"
              ? round(invoices.reduce((sum, invoice) => sum + num(invoice.amount), 0) - refundedAmount)
              : null,
            returnCount: returns.length,
            expectedArrival: cargos[0]?.receivedDate ?? null,
            invoiceStatus,
            orderStatus,
            cargos: cargos.map(({ cargoInvoices, returns: cargoReturns, ...cargo }) => ({
              returns: cargoReturns.map((row) => ({
                ...row,
                refundAmount: row.refundAmount === null ? null : num(row.refundAmount),
              })),
              ...cargo,
              quantityInKg: num(cargo.quantityInKg),
              quantityInLitre: num(cargo.quantityInLitre),
              invoices: cargoInvoices.map((invoice) => ({
                ...invoice,
                quantity: num(invoice.quantity),
                unitPrice: num(invoice.unitPrice),
                amount: num(invoice.amount),
              })),
            })),
          };
        });

        return {
          ...paginatedData(items, total, query),
          summary: {
            totalOrders: total,
            totalVolumeOrdered: num(ordered._sum.quantity),
            totalVolumeReceived: num(received._sum.quantityInLitre),
            invoicedByCurrency: Object.fromEntries(
              invoiced.map((row) => [
                row.currencyCode,
                { invoices: row._count, quantity: num(row._sum.quantity), amount: num(row._sum.amount) },
              ]),
            ),
            /** Refunds for shipments sent back, by the currency they were agreed in. */
            refundedByCurrency: Object.fromEntries(
              refunded
                .filter((row) => row.currencyCode !== null)
                .map((row) => [
                  row.currencyCode as string,
                  { returns: row._count, amount: num(row._sum.refundAmount) },
                ]),
            ),
          },
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  /** Splits the report window into day, month or single-period buckets. */
  private buckets(query: DepotStockMovementReportQuery) {
    const { startDate, endDate, interval } = query;
    if (interval === "period") {
      return [{ key: "period", start: startDate, end: endDate }];
    }
    const buckets: Array<{ key: string; start: Date; end: Date }> = [];
    const cursor = new Date(Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth(),
      interval === "day" ? startDate.getUTCDate() : 1,
    ));
    while (cursor <= endDate) {
      const next = new Date(cursor);
      if (interval === "day") next.setUTCDate(next.getUTCDate() + 1);
      else next.setUTCMonth(next.getUTCMonth() + 1);
      buckets.push({
        key: cursor.toISOString().slice(0, interval === "day" ? 10 : 7),
        start: cursor < startDate ? startDate : new Date(cursor),
        end: next.getTime() - 1 > endDate.getTime() ? endDate : new Date(next.getTime() - 1),
      });
      cursor.setTime(next.getTime());
    }
    return buckets;
  }

  private bucketKey(date: Date, query: DepotStockMovementReportQuery) {
    if (query.interval === "period") return "period";
    return date.toISOString().slice(0, query.interval === "day" ? 10 : 7);
  }

  /**
   * Public fuel depot stock movement: a running book ledger per depot and
   * product, built from central stock transactions. Issues are split by the
   * central stock orders behind them (internal → PSS, b2b → B2B); sale-outs
   * without a live order (manual sale-outs, or orders later rejected or
   * cancelled, which do not reverse their sale-out) land in `otherIssues` so
   * the book always balances. Loss/gain is the net of stock reconciliations.
   */
  async depotStockMovement(query: DepotStockMovementReportQuery) {
    const stockWhere: Prisma.CentralStockWhereInput = {
      ...(query.depotId && { deportId: query.depotId }),
      ...(query.itemId && { itemId: query.itemId }),
    };
    return this.db.$transaction(
      async (tx) => {
        const stocks = await tx.centralStock.findMany({
          where: stockWhere,
          select: {
            id: true,
            deport: { select: { id: true, name: true, location: true } },
            item: { select: { id: true, name: true } },
            // What it cost to land this receipt.
            chainStockFees: reportFeeSelect,
            // A local purchase is priced on the receipt itself: there is no
            // cargo and so no supplier invoice behind it.
            quantityAt20C: true,
            unitPrice: true,
            currencyCode: true,
            t1Validation: {
              select: {
                nomination: {
                  select: {
                    nominationVessels: {
                      select: {
                        stock: {
                          select: {
                            cargo: {
                              select: {
                                cargoInvoices: { select: { id: true, quantity: true, unitPrice: true, currencyCode: true } },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        });
        const ids = stocks.map((stock) => stock.id);
        const range = { gte: query.startDate, lte: query.endDate };
        const [before, transactions, orders] = await Promise.all([
          tx.stockTransaction.groupBy({
            by: ["centralStockId", "type"],
            where: { centralStockId: { in: ids }, createdAt: { lt: query.startDate } },
            orderBy: [{ centralStockId: "asc" }, { type: "asc" }],
            _sum: { quantity: true },
          }),
          tx.stockTransaction.findMany({
            where: { centralStockId: { in: ids }, createdAt: range },
            select: { centralStockId: true, type: true, quantity: true, createdAt: true },
          }),
          tx.centralStockOrder.findMany({
            where: { centralStockId: { in: ids }, createdAt: range, status: { notIn: ["rejected", "cancelled"] } },
            select: { centralStockId: true, orderType: true, quantity: true, createdAt: true },
          }),
        ]);

        const combos = new Map<string, {
          depot: (typeof stocks)[number]["deport"];
          product: (typeof stocks)[number]["item"];
          invoices: Map<string, Invoice>;
          opening: number;
          movements: Map<string, Movement>;
        }>();
        const comboOf = new Map<string, string>();
        for (const stock of stocks) {
          const key = `${stock.deport.id}:${stock.item.id}`;
          const combo = combos.get(key) ?? {
            depot: stock.deport, product: stock.item, invoices: new Map(), opening: 0, movements: new Map(),
          };
          /*
           * What this receipt's fuel cost, for the weighted unit cost below.
           *
           * An **imported** receipt is costed by its cargo's supplier
           * invoices, and one nomination can load from several vessels, so
           * every cargo behind it contributes.
           *
           * A **local purchase** has no cargo and no invoice: the price is on
           * the receipt. It is folded in as an invoice of its own so the
           * depot's unit cost stays quantity-weighted across both kinds, and
           * so `pricing()` still reports "mixed" rather than a meaningless
           * average when a local purchase was bought in another currency.
           */
          for (const vessel of stock.t1Validation?.nomination.nominationVessels ?? []) {
            for (const invoice of vessel.stock.cargo.cargoInvoices) {
              combo.invoices.set(invoice.id, invoice);
            }
          }
          if (!stock.t1Validation && stock.unitPrice !== null && stock.currencyCode) {
            combo.invoices.set(stock.id, {
              id: stock.id,
              quantity: stock.quantityAt20C,
              unitPrice: stock.unitPrice,
              currencyCode: stock.currencyCode,
            });
          }
          combos.set(key, combo);
          comboOf.set(stock.id, key);
        }

        for (const row of before) {
          combos.get(comboOf.get(row.centralStockId)!)!.opening += signed(row.type, num(row._sum.quantity));
        }
        const movementAt = (centralStockId: string, date: Date) => {
          const combo = combos.get(comboOf.get(centralStockId)!)!;
          const key = this.bucketKey(date, query);
          const movement = combo.movements.get(key) ?? emptyMovement();
          combo.movements.set(key, movement);
          return movement;
        };
        const landedByStock = new Map(stocks.map((stock) => [stock.id, presentFees(stock.chainStockFees)]));
        // A receipt's landing cost is counted once, in the period it was
        // received; a second `received` movement on the same receipt must not
        // charge it again.
        const feesCounted = new Set<string>();
        for (const row of transactions) {
          const movement = movementAt(row.centralStockId, row.createdAt);
          const quantity = num(row.quantity);
          if (row.type === "received") {
            movement.received += quantity;
            if (!feesCounted.has(row.centralStockId)) {
              feesCounted.add(row.centralStockId);
              const landed = landedByStock.get(row.centralStockId);
              if (landed) {
                movement.landingFeeTotals = sumFeeTotals([movement.landingFeeTotals, landed.feeTotals]);
                movement.landingFeeCount += landed.feeCount;
              }
            }
          }
          else if (row.type === "saleOut") movement.saleOut += quantity;
          else movement.lossGain += signed(row.type, quantity);
        }
        for (const row of orders) {
          const movement = movementAt(row.centralStockId, row.createdAt);
          if (row.orderType === "internal") movement.issuedToPss += num(row.quantity);
          else movement.issuedToB2b += num(row.quantity);
        }

        const buckets = this.buckets(query);
        const totals = { ...emptyMovement(), otherIssues: 0, openingStock: 0, closingBookStock: 0 };
        const landingFeeTotals: Record<string, number> = {};
        let landingFeeCount = 0;
        const stockValueByCurrency: Record<string, number> = {};
        const rows = [];
        for (const combo of combos.values()) {
          const { unitPrice: unitCost, currency } = pricing(Array.from(combo.invoices.values()));
          let balance = combo.opening;
          totals.openingStock += balance;
          for (const bucket of buckets) {
            const movement = combo.movements.get(bucket.key);
            if (!movement && round(balance) === 0) continue;
            const m = movement ?? emptyMovement();
            const otherIssues = m.saleOut - m.issuedToPss - m.issuedToB2b;
            const closing = balance + m.received - m.saleOut + m.lossGain;
            rows.push({
              date: bucket.key,
              periodStart: bucket.start,
              periodEnd: bucket.end,
              depot: combo.depot,
              product: combo.product,
              openingStock: round(balance),
              received: round(m.received),
              issuedToPss: round(m.issuedToPss),
              issuedToB2b: round(m.issuedToB2b),
              otherIssues: round(otherIssues),
              lossGain: round(m.lossGain),
              closingBookStock: round(closing),
              // No physical dip / count is captured for central depots yet.
              physicalStock: null,
              variance: null,
              unitCost,
              currency,
              stockValue: unitCost === null ? null : round(closing * unitCost),
              // What landing the stock received in this period cost. `{}` when
              // no fee was charged, so every row reads the same way.
              landingFeeTotals: m.landingFeeTotals,
              landingFeeCount: m.landingFeeCount,
            });
            totals.received += m.received;
            totals.issuedToPss += m.issuedToPss;
            totals.issuedToB2b += m.issuedToB2b;
            totals.otherIssues += otherIssues;
            totals.lossGain += m.lossGain;
            Object.assign(landingFeeTotals, sumFeeTotals([landingFeeTotals, m.landingFeeTotals]));
            landingFeeCount += m.landingFeeCount;
            balance = closing;
          }
          totals.closingBookStock += balance;
          if (unitCost !== null && currency) {
            stockValueByCurrency[currency] = round((stockValueByCurrency[currency] ?? 0) + balance * unitCost);
          }
        }
        rows.sort((a, b) =>
          a.periodStart.getTime() - b.periodStart.getTime()
          || a.depot.name.localeCompare(b.depot.name)
          || a.product.name.localeCompare(b.product.name));
        // A column sort asked for overrides that order (stable, so ties keep it).
        sortRowsBy(rows, query);

        const { skip, take } = paginationArgs(query);
        return {
          ...paginatedData(rows.slice(skip, skip + take), rows.length, query),
          summary: {
            interval: query.interval,
            startDate: query.startDate,
            endDate: query.endDate,
            openingStock: round(totals.openingStock),
            received: round(totals.received),
            issuedToPss: round(totals.issuedToPss),
            issuedToB2b: round(totals.issuedToB2b),
            otherIssues: round(totals.otherIssues),
            lossGain: round(totals.lossGain),
            closingBookStock: round(totals.closingBookStock),
            stockValueByCurrency,
            // Never added across currencies — see `sumFeeTotals`.
            landingFeeTotals,
            landingFeeCount,
          },
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
}
