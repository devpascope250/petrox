import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { NotFoundError } from "../../utils/errors.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { day, itemRef, presentItem, unitRef, userName } from "./lubbay-shared.js";
import { tradedUnder } from "../items/items-catalogue.js";
import { poBalances } from "./lubbay-po-payments.js";
import { presentSale } from "./lubbay-sales.js";
import { LubBayStockStatus } from "./lubbay-stock-status.js";
import { heldAt } from "./lubbay-place-stock.js";
import type { DayReportQuery, ItemSalesReportQuery, PeriodReportQuery, TransferReportQuery, YearReportQuery } from "./lubbay.schema.js";

const round = (n: number) => Math.round(n * 100) / 100;
const MONTHS = 12;
const months = () => Array.from({ length: MONTHS }, () => 0);
/** The product group a line is summed under on the day sheet: its Item (Lubrifiants, Pneus…), or its Class. */
const groupOf = (path: string[]) => (path.length > 2 ? path[1] : path[0]) ?? "—";

const saleReportSelect = {
  id: true, saleNo: true, saleDate: true, customerName: true, plate: true, discount: true, discountNote: true,
  total: true, ebmSlipNo: true, note: true, status: true, approvedAt: true, cancelledAt: true, cancelReason: true, createdAt: true,
  /** The client invoice that bills its credit, once invoiced. */
  invoice: { select: { id: true, invoiceNo: true, status: true, paidAt: true } },
  site: { select: { id: true, name: true } },
  client: { select: { id: true, clientCode: true, name: true } },
  creator: { select: { id: true, firstName: true, lastName: true } },
  approver: { select: { id: true, firstName: true, lastName: true } },
  canceller: { select: { id: true, firstName: true, lastName: true } },
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true, quantity: true, factor: true, unitPrice: true, priceFrom: true, total: true, isService: true, washerShare: true, item: itemRef, itemUnit: unitRef,
      washers: { select: { user: { select: { id: true, firstName: true, lastName: true } } } },
      picks: { select: { id: true, quantity: true, batch: { select: { id: true, reference: true, expirationDate: true, origin: true, itemUnit: { select: { factorialValue: true, unit: { select: { code: true } } } } } } } },
    },
  },
  payments: { orderBy: { id: "asc" }, select: { id: true, amount: true, reference: true, account: { select: { id: true, code: true, name: true, type: true } } } },
} satisfies Prisma.LubBaySaleSelect;

/**
 * "Main stock report", as the old system's menu named it: read-only reports
 * off the LubBay documents — transfers, P.Os and their payment, monthly
 * receipts and sales, a site's day sheet (Feuille de Tour – Bay, and its
 * Piste form with the day's stock), General
 * Item(s) Sales, and the clients' bay credits. Site staff only ever see their own site.
 */
export class LubBayReports {
  constructor(private db: PrismaClient) {}

  private siteOf(actor: AuthUser, siteId?: string) {
    return isSiteBound(actor) ? (actor.siteId ?? "none") : siteId;
  }

  /**
   * Stock Evaluation Report, as the old system printed it: one place on one day,
   * every pack the place holds or has held, grouped by its Item (the old
   * "category") and numbered; the theory, physical and EBM quantities and the
   * observation of each pack counted that day (null where none was).
   * Several counts the same day: the later one's line wins.
   */
  async evaluation(query: DayReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId) ?? null;
    const site = siteId ? await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } }) : null;
    if (siteId && !site) throw new NotFoundError("Site");
    const counts = await this.db.lubBayCount.findMany({
      where: { countDate: query.date, ...(siteId ? { siteId } : { level: "central" }) },
      orderBy: { createdAt: "asc" },
      select: {
        id: true, countNo: true, status: true, cancelReason: true,
        lines: { select: { itemUnitId: true, theory: true, physical: true, ebm: true, comment: true } },
      },
    });
    const counted = new Map<string, { theory: number; physical: number; ebm: number | null; comment: string | null; countNo: string }>();
    for (const count of counts) for (const line of count.lines) {
      counted.set(line.itemUnitId, {
        theory: Number(line.theory), physical: Number(line.physical), ebm: line.ebm === null ? null : Number(line.ebm), comment: line.comment, countNo: count.countNo,
      });
    }
    const held = await heldAt(this.db, { siteId }, {}, { includeEmpty: true });
    const unitIds = [...new Set([...held.map((h) => h.itemUnitId), ...counted.keys()])];
    const units = await this.db.itemUnit.findMany({ where: { id: { in: unitIds } }, select: { ...unitRef.select, item: itemRef } });
    type Row = { itemUnit: Omit<(typeof units)[number], "item">; item: ReturnType<typeof presentItem> };
    const groups = new Map<string, Row[]>();
    for (const { item, ...unit } of units) {
      const presented = presentItem(item);
      // The pack's Item is the old category; a pack sold as an Item itself stands under its Class.
      const group = presented.path.length > 2 ? presented.path[presented.path.length - 2] : presented.path[0];
      groups.set(group, [...(groups.get(group) ?? []), { itemUnit: unit, item: presented }]);
    }
    return {
      date: day(query.date), site, counts: counts.map(({ lines, ...count }) => ({ ...count, lines: lines.length })),
      groups: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, rows]) => ({
        name,
        rows: rows.sort((a, b) => a.item.name.localeCompare(b.item.name) || a.itemUnit.unit.code.localeCompare(b.itemUnit.unit.code))
          .map((row) => ({ ...row, ...(counted.get(row.itemUnit.id) ?? { theory: null, physical: null, ebm: null, comment: null, countNo: null }) })),
      })),
    };
  }

  /**
   * Transfer report(s): what was sent (approved) or received, per line, in a period.
   * Quantities as they were transferred, in the item's own measure (litres, pieces):
   * never converted to packs (22 L of a 12×1 L pack is 22, not 1.83).
   */
  async transfers(query: TransferReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    const received = query.type === "received";
    const range = { gte: query.startDate, lte: query.endDate };
    const rows = await this.db.lubBayTransferLine.findMany({
      where: {
        ...(query.classId || query.itemId ? { item: tradedUnder(query) } : {}),
        transfer: {
          ...(siteId ? { siteId } : {}),
          ...(received ? { status: "received", receivedAt: range } : { status: { in: ["approved", "received"] }, approvedAt: range }),
        },
      },
      select: {
        id: true, baseQuantity: true, factor: true, receivedQuantity: true, item: itemRef, itemUnit: unitRef,
        picks: { select: { received: true } },
        transfer: { select: { id: true, transferNo: true, status: true, approvedAt: true, receivedAt: true, site: { select: { id: true, name: true } } } },
      },
      orderBy: [{ transfer: received ? { receivedAt: "desc" } : { approvedAt: "desc" } }, { id: "asc" }],
      take: 5000,
    });
    const lines = rows.map(({ item, baseQuantity, factor, receivedQuantity, picks, transfer, ...row }) => {
      const sent = Number(baseQuantity);
      // Received as the picks took it in (exact); a line with no picks from what was typed on it.
      const picked = picks.filter((p) => p.received !== null);
      const got = receivedQuantity === null ? null
        : picked.length ? round(picked.reduce((n, p) => n + Number(p.received), 0)) : round(Number(receivedQuantity) * factor);
      return {
        ...row, item: presentItem(item), transfer: { id: transfer.id, transferNo: transfer.transferNo, status: transfer.status },
        site: transfer.site, date: (received ? transfer.receivedAt : transfer.approvedAt)?.toISOString() ?? null,
        sent, received: got, short: got === null ? null : round(sent - got),
      };
    });
    return { type: query.type, lines, totals: { lines: lines.length, transfers: new Set(lines.map((l) => l.transfer.id)).size } };
  }

  /** General PO / PO By Supplier: P.Os raised in a period, line by line, with what is paid; and per supplier. */
  async purchaseOrders(query: PeriodReportQuery) {
    const receipts = await this.db.lubBayReceipt.findMany({
      where: {
        type: "supplier", status: { in: ["approved", "delivered"] }, createdAt: { gte: query.startDate, lte: query.endDate },
        ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      },
      select: {
        id: true, receiptNo: true, status: true, createdAt: true, receivedDate: true, reference: true,
        supplier: { select: { id: true, name: true } },
        lines: { orderBy: { id: "asc" }, select: { id: true, quantity: true, unitPrice: true, item: itemRef, itemUnit: unitRef } },
      },
      orderBy: { createdAt: "asc" },
    });
    const balances = await poBalances(this.db, receipts.map((r) => r.id));
    const orders = receipts.map(({ lines, receivedDate, ...row }) => ({
      ...row, receivedDate: day(receivedDate), ...balances.get(row.id)!,
      lines: lines.map(({ item, quantity, unitPrice, ...line }) => ({
        ...line, item: presentItem(item), quantity: Number(quantity), unitPrice: unitPrice === null ? null : Number(unitPrice),
        totalPrice: unitPrice === null ? null : Number(quantity.mul(unitPrice).toFixed(2)),
      })),
    }));
    const bySupplier = new Map<string, { supplier: { id: string; name: string }; orders: number; total: number; paid: number; balance: number }>();
    for (const order of orders) {
      const supplier = order.supplier ?? { id: "none", name: "—" };
      const row = bySupplier.get(supplier.id) ?? { supplier, orders: 0, total: 0, paid: 0, balance: 0 };
      row.orders += 1; row.total = round(row.total + order.total); row.paid = round(row.paid + order.paid); row.balance = round(row.balance + order.balance);
      bySupplier.set(supplier.id, row);
    }
    const sum = (key: "total" | "paid" | "balance") => round(orders.reduce((s, o) => s + o[key], 0));
    return {
      orders, suppliers: [...bySupplier.values()].sort((a, b) => b.total - a.total),
      totals: { orders: orders.length, total: sum("total"), paid: sum("paid"), balance: sum("balance") },
    };
  }

  /**
   * Monthly Product Receipt, per unit, month by month, in litres/pieces as recorded (never
   * packs): with no site, what P.Os delivered
   * into central; with a site, what that site received from central (transfers taken in,
   * valued at the batches' cost). Narrowed to a Class or an Item like the Items page.
   */
  async monthlyReceipts(query: YearReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    const year = { gte: new Date(Date.UTC(query.year, 0, 1)), lt: new Date(Date.UTC(query.year + 1, 0, 1)) };
    const item = query.classId || query.itemId ? { item: tradedUnder(query) } : {};
    if (siteId) {
      const lines = await this.db.lubBayTransferLine.findMany({
        where: { ...item, receivedQuantity: { not: null }, transfer: { siteId, status: "received", receivedAt: year } },
        select: {
          receivedQuantity: true, factor: true, item: itemRef, itemUnit: unitRef, transfer: { select: { receivedAt: true } },
          picks: { select: { received: true, batch: { select: { unitCost: true } } } },
        },
      });
      return this.monthly(lines.map((line) => ({
        item: line.item, itemUnit: line.itemUnit, month: line.transfer.receivedAt!.getUTCMonth(),
        quantity: line.picks.some((p) => p.received !== null)
          ? line.picks.reduce((n, p) => n + Number(p.received ?? 0), 0) : Number(line.receivedQuantity) * line.factor,
        amount: line.picks.reduce((n, p) => n + Number(p.received ?? 0) * Number(p.batch.unitCost ?? 0), 0),
      })), query.year);
    }
    const lines = await this.db.lubBayReceiptLine.findMany({
      where: { ...item, receipt: { type: "supplier", status: "delivered", receivedDate: year } },
      select: { quantity: true, baseQuantity: true, unitPrice: true, item: itemRef, itemUnit: unitRef, receipt: { select: { receivedDate: true } } },
    });
    return this.monthly(lines.map((line) => ({
      item: line.item, itemUnit: line.itemUnit, month: line.receipt.receivedDate!.getUTCMonth(),
      quantity: Number(line.baseQuantity), amount: line.unitPrice === null ? 0 : Number(line.quantity.mul(line.unitPrice)),
    })), query.year);
  }

  /** Sells Product Monthly / Sells Amount Monthly: approved bay sales per unit, month by month; narrowed to a Class or Item when asked. */
  async monthlySales(query: YearReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    const lines = await this.db.lubBaySaleLine.findMany({
      where: { ...(query.classId || query.itemId ? { item: tradedUnder(query) } : {}), sale: { status: "approved", ...(siteId ? { siteId } : {}), saleDate: { gte: new Date(Date.UTC(query.year, 0, 1)), lt: new Date(Date.UTC(query.year + 1, 0, 1)) } } },
      select: { quantity: true, total: true, item: itemRef, itemUnit: unitRef, sale: { select: { saleDate: true } } },
    });
    return this.monthly(lines.map((line) => ({
      item: line.item, itemUnit: line.itemUnit, month: line.sale.saleDate.getUTCMonth(), quantity: Number(line.quantity), amount: Number(line.total),
    })), query.year);
  }

  private monthly(
    rows: Array<{ item: Prisma.ItemGetPayload<typeof itemRef>; itemUnit: Prisma.ItemUnitGetPayload<typeof unitRef>; month: number; quantity: number; amount: number }>,
    year: number,
  ) {
    const byUnit = new Map<string, { item: ReturnType<typeof presentItem>; unit: { id: string; code: string; name: string }; quantity: number[]; amount: number[] }>();
    const monthTotals = months();
    for (const row of rows) {
      const entry = byUnit.get(row.itemUnit.id) ?? { item: presentItem(row.item), unit: row.itemUnit.unit, quantity: months(), amount: months() };
      entry.quantity[row.month] = round(entry.quantity[row.month] + row.quantity);
      entry.amount[row.month] = round(entry.amount[row.month] + row.amount);
      monthTotals[row.month] = round(monthTotals[row.month] + row.amount);
      byUnit.set(row.itemUnit.id, entry);
    }
    const units = [...byUnit]
      .map(([key, entry]) => ({ ...entry, key, totalQuantity: round(entry.quantity.reduce((a, b) => a + b, 0)), totalAmount: round(entry.amount.reduce((a, b) => a + b, 0)) }))
      .sort((a, b) => a.item.path.join(" › ").localeCompare(b.item.path.join(" › ")) || a.unit.code.localeCompare(b.unit.code));
    return { year, units, monthTotals, total: round(monthTotals.reduce((a, b) => a + b, 0)) };
  }

  /**
   * Feuille de Tour – Bay: one site's day. Sales per product group, the month
   * so far, how it was paid (cash, electronic, credit), the discounts, and the
   * gap between what was sold and what is accounted for. Approved sales only.
   */
  async daySheet(query: DayReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    if (!siteId) throw new NotFoundError("Site");
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } });
    if (!site) throw new NotFoundError("Site");
    const dayStart = query.date;
    const monthStart = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth(), 1));
    const [sales, month, drafts] = await Promise.all([
      this.db.lubBaySale.findMany({ where: { siteId, status: "approved", saleDate: dayStart }, select: saleReportSelect, orderBy: { createdAt: "asc" } }),
      this.db.lubBaySaleLine.findMany({
        where: { sale: { siteId, status: "approved", saleDate: { gte: monthStart, lt: dayStart } } },
        select: { total: true, item: itemRef },
      }),
      this.db.lubBaySale.count({ where: { siteId, status: "draft", saleDate: dayStart } }),
    ]);
    const presented = sales.map(presentSale);

    const groups = new Map<string, { group: string; today: number; before: number }>();
    const group = (name: string) => groups.get(name) ?? (groups.set(name, { group: name, today: 0, before: 0 }), groups.get(name)!);
    for (const sale of presented) for (const line of sale.lines) group(groupOf(line.item.path)).today += line.total;
    for (const line of month) group(groupOf(presentItem(line.item).path)).before += Number(line.total);

    const accounts = new Map<string, { account: { id: string; name: string; type: string }; amount: number }>();
    for (const sale of presented) for (const p of sale.payments) {
      const row = accounts.get(p.account.id) ?? { account: p.account, amount: 0 };
      row.amount = round(row.amount + p.amount); accounts.set(p.account.id, row);
    }
    const payments = [...accounts.values()];
    const cash = round(payments.filter((p) => p.account.type === "cash").reduce((s, p) => s + p.amount, 0));
    const electronic = round(payments.filter((p) => p.account.type !== "cash").reduce((s, p) => s + p.amount, 0));
    const total = round(presented.reduce((s, sale) => s + sale.total, 0));
    const discount = round(presented.reduce((s, sale) => s + sale.discount, 0));
    const credit = round(presented.reduce((s, sale) => s + sale.credit, 0));

    return {
      site, date: day(dayStart), pendingDrafts: drafts,
      groups: [...groups.values()]
        .map((g) => ({ group: g.group, today: round(g.today), before: round(g.before), cumul: round(g.today + g.before) }))
        .sort((a, b) => a.group.localeCompare(b.group)),
      payments,
      credits: presented.filter((s) => s.credit > 0).map((s) => ({ saleNo: s.saleNo, client: s.client, customerName: s.customerName, amount: s.credit })),
      discounts: presented.filter((s) => s.discount > 0).map((s) => ({ saleNo: s.saleNo, beneficiary: s.discountNote, amount: s.discount })),
      summary: {
        /** Vente total: everything sold, before discounts. */
        total,
        discount,
        /** What the buyers owed after discounts. */
        net: round(total - discount),
        electronic, cash, credit,
        /** Écart: owed less what is accounted for (cash, electronic, credit). Zero when it all adds up. */
        gap: round(total - discount - cash - electronic - credit),
        sales: presented.length,
      },
      sales: presented,
    };
  }

  /**
   * General Item(s) Sales: what was sold in a period, item by item in the unit
   * it was sold in — quantity, unit price and amount — for one site, and for
   * one seller (who entered the sale) when asked. Approved sales only; the
   * prices are the ones each line was sold at, so an item sold at two prices
   * is shown on two rows. Services are listed too, flagged. A Class, or one
   * Item under it, narrows the rows; the seller list stays the whole period's.
   */
  async itemSales(query: ItemSalesReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    const saleWhere: Prisma.LubBaySaleWhereInput = {
      status: "approved", saleDate: { gte: query.startDate, lte: query.endDate },
      ...(siteId ? { siteId } : {}),
    };
    const [lines, sellers] = await Promise.all([
      this.db.lubBaySaleLine.findMany({
        where: {
          ...(query.classId || query.itemId ? { item: tradedUnder(query) } : {}),
          sale: { ...saleWhere, ...(query.sellerId ? { createdBy: query.sellerId } : {}) },
        },
        select: { quantity: true, unitPrice: true, total: true, isService: true, item: itemRef, itemUnit: unitRef, saleId: true },
      }),
      // Who sold in the period at this site, for the seller filter.
      this.db.lubBaySale.findMany({ where: saleWhere, distinct: ["createdBy"], select: { creator: userName } }),
    ]);

    const rows = new Map<string, {
      item: ReturnType<typeof presentItem>; unit: { id: string; code: string; name: string; factor: number };
      unitPrice: number; isService: boolean; quantity: number; amount: number; sales: Set<string>;
    }>();
    for (const line of lines) {
      const unitPrice = Number(line.unitPrice);
      const key = `${line.itemUnit.id}|${unitPrice}|${line.isService}`;
      const row = rows.get(key) ?? {
        item: presentItem(line.item),
        unit: { ...line.itemUnit.unit, factor: 1 }, // the pack is a label only
        unitPrice, isService: line.isService, quantity: 0, amount: 0, sales: new Set<string>(),
      };
      row.quantity += Number(line.quantity); row.amount += Number(line.total); row.sales.add(line.saleId);
      rows.set(key, row);
    }
    const items = [...rows.values()]
      .map(({ sales, ...row }) => ({ ...row, quantity: round(row.quantity), amount: round(row.amount), sales: sales.size }))
      .sort((a, b) => Number(a.isService) - Number(b.isService)
        || a.item.path.join(" › ").localeCompare(b.item.path.join(" › "))
        || a.unit.code.localeCompare(b.unit.code) || a.unitPrice - b.unitPrice);
    return {
      period: { startDate: day(query.startDate), endDate: day(query.endDate) },
      items,
      sellers: sellers.map((s) => s.creator).sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`)),
      totals: {
        rows: items.length,
        sales: new Set(lines.map((l) => l.saleId)).size,
        amount: round(items.reduce((sum, row) => sum + row.amount, 0)),
        products: round(items.filter((row) => !row.isService).reduce((sum, row) => sum + row.amount, 0)),
        services: round(items.filter((row) => row.isService).reduce((sum, row) => sum + row.amount, 0)),
      },
    };
  }

  /**
   * Feuille de Tour – Bay (Piste): the day sheet, with the site's stock info
   * for that day under it, pack by pack in the base measure (litres, pieces):
   * Stock début, Réceptions (transfers received), Transferts (sent away),
   * Ajustements (counts), Quantité vendue, P.U vente (per litre / piece),
   * Total ventes, Stock fin. Stock moves are dated when entered, as on Stock status;
   * the selling price and total come from the day's approved sales.
   */
  async daySheetPiste(query: DayReportQuery, actor: AuthUser) {
    const sheet = await this.daySheet(query, actor);
    const dayEnd = new Date(query.date.getTime() + 24 * 60 * 60 * 1000 - 1);
    const status = await new LubBayStockStatus(this.db).report(
      { siteId: sheet.site.id, startDate: query.date, endDate: dayEnd, page: 1, pageSize: Number.MAX_SAFE_INTEGER, search: undefined },
      actor,
    );
    // A line is typed in any unit and drawn from any pack of the item, so the day's price is
    // per item and per base unit (litre, piece), applied to what each pack gave.
    const sold = new Map<string, { base: number; amount: number }>();
    for (const sale of sheet.sales) for (const line of sale.lines) {
      if (line.isService) continue;
      const row = sold.get(line.item.id) ?? { base: 0, amount: 0 };
      row.base += line.quantity * (line.factor || 1); row.amount += line.total; sold.set(line.item.id, row);
    }
    const stock = status.items.map((row) => {
      const sales = sold.get(row.item.id);
      const perBase = sales && sales.base ? sales.amount / sales.base : null;
      return {
        item: row.item, unit: row.unit,
        opening: row.opening, received: row.in, transferred: row.out, adjust: row.adjust, sold: row.sold,
        unitPrice: perBase === null ? null : round(perBase),
        amount: perBase === null ? 0 : round(row.sold * perBase),
        closing: row.closing,
      };
    });
    return {
      ...sheet,
      stock,
      stockTotals: { amount: round(stock.reduce((sum, row) => sum + row.amount, 0)), items: stock.length },
    };
  }

  /**
   * Feuille de Tour – Ikinamba (the old fnrrptikinamba, and fnrrptikinambarange
   * for several days): a car wash's takings. Recette lavage (services) and
   * recette produits, paid electronically per account, the expenses and the
   * credit given, the cash to hand in, and RECETTES LAVAGE per washer: each
   * service is split evenly between its washers, gross and washer part, the
   * company keeping the rest. Every sale not cancelled — a day not yet signed
   * off counts too, as in the old sheet; `drafts` says how many are waiting.
   */
  async carWashSheet(query: PeriodReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    if (!siteId) throw new NotFoundError("Site");
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } });
    if (!site) throw new NotFoundError("Site");
    const saleDate = { gte: query.startDate, lte: query.endDate };
    const [sales, expenses] = await Promise.all([
      this.db.lubBaySale.findMany({ where: { siteId, status: { not: "cancelled" }, saleDate }, select: saleReportSelect, orderBy: { createdAt: "asc" } }),
      this.db.expense.findMany({
        where: { siteId, expenseDate: saleDate, status: { in: ["approved", "paid"] } },
        select: { expenseNo: true, amount: true, description: true, item: { select: { name: true } } }, orderBy: { expenseDate: "asc" },
      }),
    ]);
    const presented = sales.map((sale) => ({ ...presentSale(sale), raw: sale }));
    let services = 0, products = 0;
    const washers = new Map<string, { washer: { id: string; firstName: string; lastName: string } | null; gross: number; share: number; services: number }>();
    for (const sale of presented) for (const line of sale.raw.lines) {
      const total = Number(line.total);
      if (!line.isService) { products += total; continue; }
      services += total;
      const share = Number(line.washerShare ?? 0);
      const who = line.washers.length ? line.washers.map((w) => w.user) : [null];
      for (const person of who) {
        const key = person?.id ?? "";
        const row = washers.get(key) ?? { washer: person, gross: 0, share: 0, services: 0 };
        row.gross += total / who.length; row.share += share / who.length; row.services += 1 / who.length;
        washers.set(key, row);
      }
    }
    const accounts = new Map<string, { account: { id: string; name: string; type: string }; amount: number }>();
    for (const sale of presented) for (const p of sale.payments) {
      const row = accounts.get(p.account.id) ?? { account: p.account, amount: 0 };
      row.amount = round(row.amount + p.amount); accounts.set(p.account.id, row);
    }
    const electronic = [...accounts.values()].filter((p) => p.account.type !== "cash").sort((a, b) => a.account.name.localeCompare(b.account.name));
    const cashPaid = round([...accounts.values()].filter((p) => p.account.type === "cash").reduce((s, p) => s + p.amount, 0));
    const credits = new Map<string, { client: { id: string; clientCode: string; name: string | null } | null; name: string | null; amount: number }>();
    for (const sale of presented) if (sale.credit > 0) {
      const key = sale.client?.id ?? `walk-in:${sale.customerName ?? ""}`;
      const row = credits.get(key) ?? { client: sale.client, name: sale.client?.name ?? sale.customerName, amount: 0 };
      row.amount = round(row.amount + sale.credit); credits.set(key, row);
    }
    const discount = round(presented.reduce((s, sale) => s + sale.discount, 0));
    const electronicTotal = round(electronic.reduce((s, p) => s + p.amount, 0));
    const expenseTotal = round(expenses.reduce((s, e) => s + Number(e.amount), 0));
    const creditTotal = round([...credits.values()].reduce((s, c) => s + c.amount, 0));
    const total = round(services + products);
    const rows = [...washers.values()]
      .map((w) => ({ washer: w.washer, services: round(w.services), gross: round(w.gross), share: round(w.share), company: round(w.gross - w.share) }))
      .sort((a, b) => (a.washer ? 0 : 1) - (b.washer ? 0 : 1) || `${a.washer?.firstName} ${a.washer?.lastName}`.localeCompare(`${b.washer?.firstName} ${b.washer?.lastName}`));
    return {
      site, startDate: day(query.startDate), endDate: day(query.endDate),
      drafts: presented.filter((s) => s.status === "draft").length,
      sales: presented.length,
      services: round(services), products: round(products), total, discount,
      electronic, electronicTotal,
      expenses: expenses.map((e) => ({ expenseNo: e.expenseNo, item: e.item.name, description: e.description, amount: Number(e.amount) })), expenseTotal,
      credits: [...credits.values()].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")), creditTotal,
      /** CASH A VERSER: sold, less discounts, electronic payments, credit given and expenses paid from the till. */
      cashToHand: round(total - discount - electronicTotal - creditTotal - expenseTotal),
      /** Paid in cash on the sales themselves, for comparison. */
      cashPaid,
      washers: rows,
      washerTotals: {
        gross: round(rows.reduce((s, r) => s + r.gross, 0)),
        company: round(rows.reduce((s, r) => s + r.company, 0)),
        share: round(rows.reduce((s, r) => s + r.share, 0)),
      },
    };
  }

  /** Bay Credits: approved sales left partly or wholly unpaid, line by line, per client. */
  async credits(query: PeriodReportQuery, actor: AuthUser) {
    const siteId = this.siteOf(actor, query.siteId);
    const sales = await this.db.lubBaySale.findMany({
      where: {
        status: "approved", saleDate: { gte: query.startDate, lte: query.endDate },
        ...(siteId ? { siteId } : {}), ...(query.clientId ? { clientId: query.clientId } : {}),
      },
      select: saleReportSelect,
      orderBy: [{ saleDate: "asc" }, { createdAt: "asc" }],
    });
    // Credit given; once on a client invoice it is billed there, and settled when that invoice is paid.
    const owing = sales.map(presentSale).filter((sale) => sale.credit > 0).map((sale) => {
      const settled = sale.invoice?.status === "approved" && sale.invoice.paidAt !== null;
      return { ...sale, invoiced: Boolean(sale.invoice), owed: settled ? 0 : sale.credit };
    });
    type Sum = { sales: number; credit: number; invoiced: number; owed: number };
    const add = (row: Sum, sale: (typeof owing)[number]) => {
      row.sales += 1; row.credit = round(row.credit + sale.credit); row.owed = round(row.owed + sale.owed);
      if (sale.invoiced) row.invoiced = round(row.invoiced + sale.credit);
    };
    const byClient = new Map<string, { client: { id: string; clientCode: string; name: string | null } | null } & Sum>();
    const totals: Sum = { sales: 0, credit: 0, invoiced: 0, owed: 0 };
    for (const sale of owing) {
      const key = sale.client?.id ?? "none";
      const row = byClient.get(key) ?? { client: sale.client, sales: 0, credit: 0, invoiced: 0, owed: 0 };
      add(row, sale); add(totals, sale); byClient.set(key, row);
    }
    return {
      sales: owing,
      clients: [...byClient.values()].sort((a, b) => b.credit - a.credit),
      /** credit: given; invoiced: of it, on a client invoice; owed: not yet paid (an invoice paid in full settles its sales). */
      totals,
    };
  }
}
