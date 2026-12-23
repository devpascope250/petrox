import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { assertEbmFree } from "../../shared/ebm/ebm-slip.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { assertApprover, assignedTo, isApprover, D, day, itemRef, minOf, presentItem, salePackOrder, unitRef, userName, type Db } from "./lubbay-shared.js";
import { heldAt, putOn, takeFrom, type Place } from "./lubbay-place-stock.js";
import { sellingPricesOf } from "./lubbay-site-prices.js";
import { assertDayOpen } from "./lubbay-days.js";
import type { SaleBody, SaleListQuery } from "./lubbay.schema.js";

const round = (n: number) => Math.round(n * 100) / 100;
const accountRef = { select: { id: true, code: true, name: true, type: true } } as const;

const saleSelect = {
  id: true, saleNo: true, saleDate: true, customerName: true, plate: true, discount: true, discountNote: true,
  total: true, note: true, ebmSlipNo: true, status: true, approvedAt: true, cancelledAt: true, cancelReason: true, createdAt: true,
  /** The client invoice that bills its credit, once invoiced. */
  invoice: { select: { id: true, invoiceNo: true, status: true, paidAt: true } },
  site: { select: { id: true, name: true } },
  client: { select: { id: true, clientCode: true, name: true } },
  creator: userName, approver: userName, canceller: userName,
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true, quantity: true, factor: true, unitPrice: true, priceFrom: true, total: true, isService: true, washerShare: true,
      item: itemRef, itemUnit: unitRef, washers: { select: { user: userName } },
      picks: { select: { id: true, quantity: true, batch: { select: { id: true, reference: true, expirationDate: true, origin: true, itemUnit: { select: { factorialValue: true, unit: { select: { code: true } } } } } } } },
    },
  },
  payments: { orderBy: { id: "asc" }, select: { id: true, amount: true, reference: true, account: accountRef } },
} satisfies Prisma.LubBaySaleSelect;

export function presentSale({ lines, payments, saleDate, discount, total, ...row }: Prisma.LubBaySaleGetPayload<{ select: typeof saleSelect }>) {
  const paid = round(payments.reduce((sum, p) => sum + Number(p.amount), 0));
  const net = round(Number(total) - Number(discount));
  return {
    ...row,
    saleDate: day(saleDate),
    total: Number(total),
    discount: Number(discount),
    /** What the buyer owes: total less the discount. */
    net,
    paid,
    /** Left unpaid: the client's credit (Bay Credits). */
    credit: round(net - paid),
    lines: lines.map(({ item, quantity, unitPrice, total: lineTotal, picks, washers, washerShare, ...line }) => ({
      ...line, item: presentItem(item), quantity: Number(quantity), unitPrice: Number(unitPrice), total: Number(lineTotal),
      washers: washers.map((w) => w.user), washerShare: washerShare === null ? null : Number(washerShare),
      picks: picks.map(({ quantity: q, batch: { itemUnit, ...batch }, ...pick }) => ({
        ...pick, quantity: Number(q),
        // The same, in the pack the batch is held in (a sale may draw on a sister pack).
        packs: Number(q), packCode: itemUnit.unit.code, // as recorded: the pack is a label only
        batch: { ...batch, expirationDate: day(batch.expirationDate) },
      })),
    })),
    payments: payments.map(({ amount, ...p }) => ({ ...p, amount: Number(amount) })),
  };
}

/**
 * Bay sales at a LubBay site ("Selling Items"). A sale is written as a draft
 * at the site — products scanned or typed, services charged, paid by one or
 * more accounts, the rest on the client's credit — and approved by an
 * approver ("Approve Bay Sales"); only approval takes stock.
 *
 * Stock sits on the pack it came in, counted in the base measure (litres,
 * pieces). A line is sold in the base measure — its quantity × its unit's
 * factor — from its own pack first, then from the item's other packs in the
 * order `salePackOrder` gives, a fraction of a pack when that is all it is
 * short. Nothing is opened and nothing is ever put on the base unit.
 */
export class LubBaySales {
  constructor(private db: PrismaClient) {}

  private async siteFor(siteId: string, actor: AuthUser) {
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true, status: true } });
    if (!site) throw new NotFoundError("Site");
    if (isSiteBound(actor) && !(await assignedTo(this.db, actor, siteId))) throw forbidden(`You are not assigned to ${site.name}`);
    return site;
  }

  /**
   * What the sale form needs for one site: every product it holds (and the
   * packs it could open), every service, each with the price it sells at,
   * and the accounts it can be paid by.
   */
  async options(asked: string | undefined, actor: AuthUser) {
    const siteId = isSiteBound(actor) ? actor.siteId : asked;
    if (!siteId) throw new NotFoundError(isSiteBound(actor) ? "Your site" : "Site");
    const site = await this.siteFor(siteId, actor);
    const held = await heldAt(this.db, { siteId }, {});
    const heldBy = new Map<string, number>();
    for (const row of held) heldBy.set(row.itemUnitId, (heldBy.get(row.itemUnitId) ?? 0) + Number(row.quantity));
    const items = await this.db.item.findMany({
      where: {
        status: "active", parentId: { not: null }, items: { none: {} }, cuves: { none: {} },
        OR: [{ isService: true }, { id: { in: [...new Set(held.map((row) => row.itemId))] } }],
      },
      select: {
        ...itemRef.select, isService: true, itemCode: true,
        itemUnits: { where: { status: "active" }, orderBy: { factorialValue: "asc" }, select: { ...unitRef.select, barcode: true } },
      },
      orderBy: { name: "asc" },
    });
    const prices = await sellingPricesOf(this.db, siteId, items.flatMap((item) => item.itemUnits.map((unit) => unit.id)));
    const accounts = await this.db.companyAccount.findMany({
      where: { status: "active", type: { not: "coupon" }, OR: [{ siteId: null }, { siteId }] },
      select: { ...accountRef.select, requiredReference: true }, orderBy: { name: "asc" },
    });
    return {
      site,
      items: items.map(({ itemUnits, isService, itemCode, ...item }) => ({
        ...presentItem(item), isService, itemCode,
        units: itemUnits.map((unit) => {
          const price = prices.get(unit.id);
          // Held and shown as recorded; any pack of the item can fill a sale.
          // Since 2026-12-23 quantities and prices are recorded as typed (litres, pieces, kg); the pack (12X1L) is only a label: no factor.
          const per = 1;
          const itemHeld = itemUnits.reduce((sum, pack) => sum + (heldBy.get(pack.id) ?? 0), 0);
          return {
            ...unit,
            price: price ? Number(price.price) : null,
            priceFrom: price?.from ?? null,
            onHand: isService ? null : round((heldBy.get(unit.id) ?? 0) / per),
            canSell: isService ? null : round(itemHeld / per),
          };
        }),
      })),
      accounts,
      /** Who may be named on a service: the site's active people. */
      washers: await this.db.user.findMany({ where: { siteId, isActive: true }, select: userName.select, orderBy: [{ firstName: "asc" }, { lastName: "asc" }] }),
    };
  }

  /** Clients a credit sale can name. */
  clients(search?: string) {
    return this.db.client.findMany({
      where: { status: true, ...(search ? { OR: [{ name: { contains: search } }, { clientCode: { contains: search } }, { phone: { contains: search } }] } : {}) },
      // Allowed credit first: they are the ones a credit sale can name.
      select: { id: true, clientCode: true, name: true, phone: true, bayCreditAllowed: true },
      orderBy: [{ bayCreditAllowed: "desc" }, { name: "asc" }], take: 30,
    });
  }

  /** Lines priced and checked, payments checked, totals worked out. */
  private async checked(body: SaleBody, siteId: string) {
    const units = await this.db.itemUnit.findMany({
      where: { id: { in: body.lines.map((line) => line.itemUnitId) } },
      select: {
        id: true, itemId: true, status: true, factorialValue: true, unit: { select: { code: true } },
        item: { select: { name: true, status: true, isService: true, parentId: true, _count: { select: { items: true, cuves: true } } } },
      },
    });
    const prices = await sellingPricesOf(this.db, siteId, units.map((unit) => unit.id));
    const priced = body.lines.map((line, index) => {
      const unit = units.find((row) => row.id === line.itemUnitId);
      if (!unit || unit.itemId !== line.itemId) throw new BusinessError("LUBBAY_UNIT_MISMATCH", `Line ${index + 1}: that unit does not belong to the item`);
      if (!unit.item.parentId || unit.item._count.items > 0) throw new BusinessError("LUBBAY_ITEM_NOT_TRADED", `Line ${index + 1}: ${unit.item.name} groups other items — choose the one sold`);
      if (unit.item._count.cuves > 0) throw new BusinessError("LUBBAY_SALE_FUEL", `Line ${index + 1}: ${unit.item.name} is fuel — sold at the pump, not the bay`);
      if (unit.status !== "active" || unit.item.status !== "active") throw new BusinessError("LUBBAY_INACTIVE", `Line ${index + 1}: ${unit.item.name} per ${unit.unit.code} is switched off`);
      const price = prices.get(unit.id);
      if (!price) throw new BusinessError("LUBBAY_NO_SELLING_PRICE", `Line ${index + 1}: ${unit.item.name} per ${unit.unit.code} has no selling price — set its U/S.Price on Order Pricing (shared by every site) or on Site Pricing for this site`);
      const quantity = D(line.quantity);
      return {
        itemId: unit.itemId, itemUnitId: unit.id, quantity, factor: 1, // the pack is a label only
        unitPrice: price.price, priceFrom: price.from, total: quantity.mul(price.price).toDecimalPlaces(2),
        isService: unit.item.isService, name: unit.item.name, unitCode: unit.unit.code,
      };
    });
    const lines = await this.withWashers(priced, body.lines, siteId);
    // What the site cannot fill is said first, before any talk of payment.
    await this.assertCanFill(siteId, lines);
    const total = lines.reduce((sum, line) => sum.add(line.total), D(0));
    const discount = D(body.discount ?? 0);
    if (discount.greaterThan(total)) throw new BusinessError("LUBBAY_DISCOUNT_TOO_BIG", "The discount is more than the sale");
    if (discount.greaterThan(0) && !body.discountNote) throw new BusinessError("LUBBAY_DISCOUNT_WHO", "Say who the discount was granted to");
    const accounts = await this.db.companyAccount.findMany({
      where: { id: { in: body.payments.map((p) => p.accountId) } }, select: { id: true, name: true, status: true, siteId: true, requiredReference: true, type: true },
    });
    for (const payment of body.payments) {
      const account = accounts.find((row) => row.id === payment.accountId);
      if (!account || account.status !== "active" || account.type === "coupon" || (account.siteId && account.siteId !== siteId)) {
        throw new BusinessError("LUBBAY_SALE_ACCOUNT", "Choose an account in use at this site");
      }
      if (account.requiredReference && !payment.reference) throw new BusinessError("PAYMENT_REFERENCE_REQUIRED", `${account.name} needs a reference`);
    }
    const paid = body.payments.reduce((sum, p) => sum.add(D(p.amount)), D(0));
    const net = total.sub(discount);
    if (paid.greaterThan(net)) throw new BusinessError("LUBBAY_SALE_OVERPAID", `Paid ${paid.toString()} is more than the ${net.toString()} owed`);
    if (paid.lessThan(net) && !body.clientId) {
      throw new BusinessError("LUBBAY_CREDIT_NEEDS_CLIENT", `${net.sub(paid).toString()} is unpaid — choose the client it is on credit to`);
    }
    // Any active client may buy; only one allowed LubBay credit (old allow_bayselling) may leave anything unpaid.
    if (body.clientId) {
      const client = await this.db.client.findFirst({ where: { id: body.clientId, status: true }, select: { name: true, bayCreditAllowed: true } });
      if (!client) throw new NotFoundError("Active client");
      if (paid.lessThan(net) && !client.bayCreditAllowed) {
        throw new BusinessError("LUBBAY_CREDIT_NOT_ALLOWED", `${client.name} is not allowed LubBay credit — take the ${net.sub(paid).toString()} in payment, or allow it on the client`);
      }
    }
    return { lines, total, discount, payments: body.payments };
  }

  /** Whether the site could fill these lines now, from any pack of each item, in the base measure. Asked when written; approval asks again. */
  private async assertCanFill(siteId: string, lines: Array<{ itemId: string; itemUnitId: string; quantity: Prisma.Decimal; factor: number; isService: boolean; name: string; unitCode: string }>) {
    const stockLines = lines.filter((line) => !line.isService);
    if (!stockLines.length) return;
    const itemIds = [...new Set(stockLines.map((line) => line.itemId))];
    const held = await heldAt(this.db, { siteId }, { itemIds });
    const heldBy = new Map<string, number>();
    for (const row of held) heldBy.set(row.itemId, (heldBy.get(row.itemId) ?? 0) + Number(row.quantity));
    const wanted = new Map<string, number>();
    for (const line of stockLines) wanted.set(line.itemId, (wanted.get(line.itemId) ?? 0) + Number(line.quantity) * (line.factor || 1));
    for (const [itemId, need] of wanted) {
      const have = heldBy.get(itemId) ?? 0;
      if (need - have > 1e-9) {
        const line = stockLines.find((l) => l.itemId === itemId)!;
        const per = line.factor || 1;
        throw new BusinessError("LUBBAY_SALE_SHORT", `The site holds ${round(have / per)} ${line.unitCode} of ${line.name} (all its packs together), not ${round(need / per)}`);
      }
    }
  }

  async list(query: SaleListQuery, actor: AuthUser) {
    const siteId = isSiteBound(actor) ? (actor.siteId ?? "none") : query.siteId;
    const where: Prisma.LubBaySaleWhereInput = {
      saleDate: { gte: query.startDate, lte: query.endDate },
      ...(siteId ? { siteId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.clientId ? { clientId: query.clientId } : {}),
      ...(query.search ? {
        OR: [
          { saleNo: { contains: query.search } }, { customerName: { contains: query.search } }, { plate: { contains: query.search } }, { ebmSlipNo: { contains: query.search } },
          { client: { name: { contains: query.search } } }, { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBaySale.findMany({ ...paginationArgs(query), where, select: saleSelect, orderBy: sortedBy("LubBaySale", query, [{ saleDate: "desc" }, { createdAt: "desc" }])}),
      this.db.lubBaySale.count({ where }),
    ]);
    return paginatedData(rows.map(presentSale), total, query);
  }

  async find(id: string, actor?: AuthUser) {
    const row = await this.db.lubBaySale.findUnique({ where: { id }, select: saleSelect });
    if (!row || (actor && isSiteBound(actor) && row.site.id !== actor.siteId)) throw new NotFoundError("Sale");
    return presentSale(row);
  }

  private data(body: SaleBody, checked: Awaited<ReturnType<LubBaySales["checked"]>>) {
    return {
      saleDate: body.saleDate, clientId: body.clientId ?? null, customerName: body.customerName ?? null, plate: body.plate ?? null,
      discount: checked.discount, discountNote: body.discountNote ?? null, total: checked.total, note: body.note ?? null,
      // Left out by an older page: what is there stays.
      ...(body.ebmSlipNo === undefined ? {} : { ebmSlipNo: body.ebmSlipNo }),
    };
  }

  private lineData(checked: Awaited<ReturnType<LubBaySales["checked"]>>) {
    return checked.lines.map(({ name: _n, unitCode: _u, washerIds, ...line }) => ({
      ...line, ...(washerIds.length ? { washers: { create: washerIds.map((userId) => ({ userId })) } } : {}),
    }));
  }

  /**
   * A service line's washers and washer part. Only a service has washers; the
   * part is never more than the line; when it is not given, the last one used
   * for this service at this price at the site is taken (the old price list's
   * "serve value"), else none.
   */
  private async withWashers<L extends { itemId: string; unitPrice: Prisma.Decimal; total: Prisma.Decimal; isService: boolean; name: string }>(
    lines: L[], asked: SaleBody["lines"], siteId: string,
  ): Promise<Array<L & { washerIds: string[]; washerShare: Prisma.Decimal | null }>> {
    const result: Array<L & { washerIds: string[]; washerShare: Prisma.Decimal | null }> = [];
    const ids = [...new Set(asked.flatMap((line) => line.washerIds))];
    const people = ids.length ? await this.db.user.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true } }) : [];
    for (const [index, line] of lines.entries()) {
      const { washerIds, washerShare } = asked[index]!;
      const out = { ...line, washerIds: [...new Set(washerIds)], washerShare: null as Prisma.Decimal | null };
      result.push(out);
      if (!line.isService) {
        if (out.washerIds.length || washerShare) throw new BusinessError("LUBBAY_WASHER_ON_PRODUCT", `Line ${index + 1}: ${line.name} is a product — only a service has washers`);
        continue;
      }
      const missing = out.washerIds.find((id) => !people.some((p) => p.id === id));
      if (missing) throw new NotFoundError(`Line ${index + 1}: active washer`);
      if (washerShare !== undefined) out.washerShare = D(washerShare);
      else if (out.washerIds.length) {
        const last = await this.db.lubBaySaleLine.findFirst({
          where: { itemId: line.itemId, unitPrice: line.unitPrice, washerShare: { not: null }, sale: { siteId, status: { not: "cancelled" } } },
          orderBy: { sale: { createdAt: "desc" } }, select: { washerShare: true },
        });
        out.washerShare = last ? last.washerShare!.mul(line.total).div(line.unitPrice).toDecimalPlaces(2) : null;
      }
      if (out.washerShare && out.washerShare.greaterThan(line.total)) {
        throw new BusinessError("LUBBAY_WASHER_SHARE", `Line ${index + 1}: the washer part ${out.washerShare.toString()} is more than the ${line.total.toString()} charged`);
      }
    }
    return result;
  }

  async create(body: SaleBody, actor: AuthUser) {
    const site = await this.siteFor(body.siteId, actor);
    if (site.status !== "active") throw new BusinessError("LUBBAY_SITE_INACTIVE", `${site.name} is switched off`);
    await assertDayOpen(this.db, body.siteId, body.saleDate);
    const checked = await this.checked(body, body.siteId);
    await assertEbmFree(this.db, body.ebmSlipNo);
    const id = await this.db.$transaction(async (tx) => {
      const saleNo = await nextDocumentNumber(tx, { name: "lubbay-sale", period: currentPeriod(), prefix: "BS" });
      const row = await tx.lubBaySale.create({
        data: {
          saleNo, siteId: body.siteId, ...this.data(body, checked), createdBy: actor.userId,
          lines: { create: this.lineData(checked) },
          payments: { create: checked.payments.map((p) => ({ accountId: p.accountId, amount: p.amount, reference: p.reference ?? null })) },
        },
        select: { id: true },
      });
      return row.id;
    });
    return this.find(id);
  }

  async update(id: string, body: SaleBody, actor: AuthUser) {
    const current = await this.find(id, actor);
    if (current.status !== "draft") throw new BusinessError("LUBBAY_SALE_LOCKED", `${current.saleNo} is ${current.status} and can no longer change`);
    if (body.siteId !== current.site.id) throw new BusinessError("LUBBAY_SALE_SITE_FIXED", "A sale stays at its site");
    await this.siteFor(body.siteId, actor);
    await assertDayOpen(this.db, body.siteId, new Date(`${current.saleDate}T00:00:00Z`));
    await assertDayOpen(this.db, body.siteId, body.saleDate);
    const checked = await this.checked(body, body.siteId);
    await assertEbmFree(this.db, body.ebmSlipNo, { bay: id });
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBaySale.updateMany({ where: { id, status: "draft" }, data: this.data(body, checked) });
      if (!claimed.count) throw new BusinessError("LUBBAY_SALE_LOCKED", `${current.saleNo} can no longer change`);
      await tx.lubBaySaleLine.deleteMany({ where: { saleId: id } });
      await tx.lubBaySalePayment.deleteMany({ where: { saleId: id } });
      for (const line of this.lineData(checked)) await tx.lubBaySaleLine.create({ data: { ...line, saleId: id } });
      await tx.lubBaySalePayment.createMany({ data: checked.payments.map((p) => ({ saleId: id, accountId: p.accountId, amount: p.amount, reference: p.reference ?? null })) });
    });
    return this.find(id);
  }

  /** The EBM number comes off a slip printed after the sale: it may be written, or corrected, once approved too. */
  async setEbm(id: string, ebmSlipNo: string | null, actor: AuthUser) {
    const sale = await this.find(id, actor);
    if (sale.status === "cancelled") throw new BusinessError("LUBBAY_SALE_DONE", `${sale.saleNo} is cancelled`);
    await assertEbmFree(this.db, ebmSlipNo, { bay: id });
    await this.db.lubBaySale.update({ where: { id }, data: { ebmSlipNo } });
    return this.find(id);
  }

  /** Takes each product line off the site's stock in the base measure: its own pack first, then its sister packs. */
  async approve(id: string, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_SALE");
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBaySale.updateMany({ where: { id, status: "draft" }, data: { status: "approved", approvedBy: userId, approvedAt: new Date() } });
      if (!claimed.count) throw new BusinessError("LUBBAY_SALE_NOT_DRAFT", "Only a sale waiting for approval can be approved");
      const sale = await tx.lubBaySale.findUniqueOrThrow({
        where: { id },
        select: { siteId: true, lines: { where: { isService: false }, select: { id: true, itemId: true, itemUnitId: true, quantity: true, factor: true, item: { select: { name: true } }, itemUnit: { select: { factorialValue: true, unit: { select: { code: true } } } } } } },
      });
      const place: Place = { siteId: sale.siteId };
      for (const line of sale.lines) {
        let left = D(line.quantity).mul(line.factor || 1);
        /** Sells what it can off one batch; returns what it took. */
        const sell = async (batchId: string, available: Prisma.Decimal) => {
          const take = minOf(left, available);
          if (take.lessThanOrEqualTo(0) || !(await takeFrom(tx, place, batchId, take))) return D(0);
          await tx.lubBaySalePick.create({ data: { lineId: line.id, batchId, quantity: take } });
          await tx.lubBayStockMove.create({ data: { level: "site", siteId: sale.siteId, itemId: line.itemId, batchId, kind: "sale", quantity: take.negated(), saleId: id, createdBy: userId } });
          left = left.sub(take);
          return take;
        };
        const units = await tx.itemUnit.findMany({ where: { itemId: line.itemId }, select: { id: true, factorialValue: true, unit: { select: { code: true } } } });
        for (const unit of salePackOrder(line.itemUnitId, Number(left), units)) {
          if (left.lessThanOrEqualTo(0)) break;
          for (const row of await heldAt(tx, place, { itemUnitIds: [unit.id] })) {
            if (left.lessThanOrEqualTo(0)) break;
            await sell(row.batchId, row.quantity);
          }
        }
        if (left.greaterThan(0)) {
          throw new BusinessError("LUBBAY_SALE_SHORT",
            `The site no longer holds enough ${line.item.name}: ${left.toString()} short in the base unit (all its packs together)`);
        }
      }
    });
    return this.find(id);
  }

  /**
   * A draft is simply dropped. An approved sale (an approver's call) gives
   * its goods back to the batches — and so the packs — they came from.
   */
  async cancel(id: string, reason: string, actor: AuthUser) {
    const sale = await this.find(id, actor);
    if (sale.invoice && sale.invoice.status !== "rejected" && sale.invoice.status !== "cancelled") {
      throw new BusinessError("LUBBAY_SALE_INVOICED", `${sale.saleNo} is billed on invoice ${sale.invoice.invoiceNo}: take it off that invoice first`);
    }
    if (sale.status === "approved") await assertApprover(this.db, actor.userId, "LUBBAY_SALE");
    else if (!(await isApprover(this.db, actor.userId, "LUBBAY_SALE"))) await assertDayOpen(this.db, sale.site.id, new Date(`${sale.saleDate}T00:00:00Z`));
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBaySale.updateMany({
        where: { id, status: sale.status === "approved" ? "approved" : "draft", invoiceId: null },
        data: { status: "cancelled", cancelledBy: actor.userId, cancelledAt: new Date(), cancelReason: reason },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_SALE_DONE", `${sale.saleNo} is ${sale.status} and can no longer be cancelled`);
      if (sale.status !== "approved") return;
      const place: Place = { siteId: sale.site.id };
      for (const line of sale.lines) {
        for (const pick of line.picks) {
          await putOn(tx, place, { id: pick.batch.id, itemId: line.item.id }, D(pick.quantity));
          await tx.lubBayStockMove.create({
            data: { level: "site", siteId: sale.site.id, itemId: line.item.id, batchId: pick.batch.id, kind: "saleReturn", quantity: D(pick.quantity), saleId: id, createdBy: actor.userId },
          });
        }
      }
    });
    return this.find(id);
  }
}
