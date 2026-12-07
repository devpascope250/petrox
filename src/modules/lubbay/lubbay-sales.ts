import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { assertApprover, assignedTo, D, day, itemRef, minOf, presentItem, unitRef, userName, type Db } from "./lubbay-shared.js";
import { heldAt, putOn, takeFrom, type Place } from "./lubbay-place-stock.js";
import { sellingPricesOf } from "./lubbay-site-prices.js";
import type { SaleBody, SaleListQuery } from "./lubbay.schema.js";

const round = (n: number) => Math.round(n * 100) / 100;
const accountRef = { select: { id: true, code: true, name: true, type: true } } as const;

const saleSelect = {
  id: true, saleNo: true, saleDate: true, customerName: true, plate: true, discount: true, discountNote: true,
  total: true, note: true, status: true, approvedAt: true, cancelledAt: true, cancelReason: true, createdAt: true,
  site: { select: { id: true, name: true } },
  client: { select: { id: true, clientCode: true, name: true } },
  creator: userName, approver: userName, canceller: userName,
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true, quantity: true, factor: true, unitPrice: true, priceFrom: true, total: true, isService: true,
      item: itemRef, itemUnit: unitRef,
      picks: { select: { id: true, quantity: true, batch: { select: { id: true, reference: true, expirationDate: true, origin: true } } } },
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
    lines: lines.map(({ item, quantity, unitPrice, total: lineTotal, picks, ...line }) => ({
      ...line, item: presentItem(item), quantity: Number(quantity), unitPrice: Number(unitPrice), total: Number(lineTotal),
      picks: picks.map(({ quantity: q, batch, ...pick }) => ({ ...pick, quantity: Number(q), batch: { ...batch, expirationDate: day(batch.expirationDate) } })),
    })),
    payments: payments.map(({ amount, ...p }) => ({ ...p, amount: Number(amount) })),
  };
}

/**
 * Packs of the same item that can be opened to sell `unit`: bigger ones whose
 * contents are a whole number of it (a 12X1L carton holds 12 L). Smallest
 * first, so a carton is opened before a drum.
 */
function openable<U extends { id: string; factorialValue: number }>(unit: U, siblings: U[]) {
  return siblings
    .filter((other) => other.id !== unit.id && other.factorialValue > unit.factorialValue && other.factorialValue % unit.factorialValue === 0)
    .sort((a, b) => a.factorialValue - b.factorialValue);
}

/**
 * Bay sales at a LubBay site ("Selling Items"). A sale is written as a draft
 * at the site — products scanned or typed, services charged, paid by one or
 * more accounts, the rest on the client's credit — and approved by an
 * approver ("Approve Bay Sales"); only approval takes stock.
 *
 * Stock is held per unit as bought, so a line is taken from its own unit
 * first, soonest expiry first. When that runs out, a pack of the same item is
 * opened — the one conversion through the base unit: one 12X1L carton out,
 * 12 L in — recorded as its own ledger rows, and the sale takes from what it
 * held. A pack is never silently turned into its bottles anywhere else.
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
          // What could be sold of this unit: its own stock plus what bigger packs hold.
          const fromPacks = isService ? 0 : openable(unit, itemUnits)
            .reduce((sum, pack) => sum + (heldBy.get(pack.id) ?? 0) * (pack.factorialValue / unit.factorialValue), 0);
          return {
            ...unit,
            price: price ? Number(price.price) : null,
            priceFrom: price?.from ?? null,
            onHand: isService ? null : round(heldBy.get(unit.id) ?? 0),
            canSell: isService ? null : round((heldBy.get(unit.id) ?? 0) + fromPacks),
          };
        }),
      })),
      accounts,
    };
  }

  /** Clients a credit sale can name. */
  clients(search?: string) {
    return this.db.client.findMany({
      where: { status: true, ...(search ? { OR: [{ name: { contains: search } }, { clientCode: { contains: search } }, { phone: { contains: search } }] } : {}) },
      select: { id: true, clientCode: true, name: true, phone: true },
      orderBy: { name: "asc" }, take: 30,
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
    const lines = body.lines.map((line, index) => {
      const unit = units.find((row) => row.id === line.itemUnitId);
      if (!unit || unit.itemId !== line.itemId) throw new BusinessError("LUBBAY_UNIT_MISMATCH", `Line ${index + 1}: that unit does not belong to the item`);
      if (!unit.item.parentId || unit.item._count.items > 0) throw new BusinessError("LUBBAY_ITEM_NOT_TRADED", `Line ${index + 1}: ${unit.item.name} groups other items — choose the one sold`);
      if (unit.item._count.cuves > 0) throw new BusinessError("LUBBAY_SALE_FUEL", `Line ${index + 1}: ${unit.item.name} is fuel — sold at the pump, not the bay`);
      if (unit.status !== "active" || unit.item.status !== "active") throw new BusinessError("LUBBAY_INACTIVE", `Line ${index + 1}: ${unit.item.name} per ${unit.unit.code} is switched off`);
      const price = prices.get(unit.id);
      if (!price) throw new BusinessError("LUBBAY_NO_SELLING_PRICE", `Line ${index + 1}: ${unit.item.name} per ${unit.unit.code} has no price here — set it on Site Pricing or Item Prices`);
      const quantity = D(line.quantity);
      return {
        itemId: unit.itemId, itemUnitId: unit.id, quantity, factor: unit.factorialValue,
        unitPrice: price.price, priceFrom: price.from, total: quantity.mul(price.price).toDecimalPlaces(2),
        isService: unit.item.isService, name: unit.item.name, unitCode: unit.unit.code,
      };
    });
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
    if (body.clientId && !(await this.db.client.findUnique({ where: { id: body.clientId }, select: { id: true } }))) throw new NotFoundError("Client");
    return { lines, total, discount, payments: body.payments };
  }

  /** Whether the site could fill these lines now, its own packs opened if need be. Asked when written; approval asks again. */
  private async assertCanFill(siteId: string, lines: Array<{ itemId: string; itemUnitId: string; quantity: Prisma.Decimal; factor: number; isService: boolean; name: string; unitCode: string }>) {
    const stockLines = lines.filter((line) => !line.isService);
    if (!stockLines.length) return;
    const itemIds = [...new Set(stockLines.map((line) => line.itemId))];
    const [held, units] = await Promise.all([
      heldAt(this.db, { siteId }, { itemIds }),
      this.db.itemUnit.findMany({ where: { itemId: { in: itemIds }, status: "active" }, select: { id: true, itemId: true, factorialValue: true } }),
    ]);
    const heldBy = new Map<string, number>();
    for (const row of held) heldBy.set(row.itemUnitId, (heldBy.get(row.itemUnitId) ?? 0) + Number(row.quantity));
    // As approval will take it: the unit's own stock first, then packs of the same item it can be opened from.
    const wanted = new Map<string, number>();
    for (const line of stockLines) wanted.set(line.itemUnitId, (wanted.get(line.itemUnitId) ?? 0) + Number(line.quantity));
    for (const [itemUnitId, quantity] of wanted) {
      const unit = units.find((row) => row.id === itemUnitId)!;
      let left = quantity - (heldBy.get(itemUnitId) ?? 0);
      heldBy.set(itemUnitId, Math.max(0, (heldBy.get(itemUnitId) ?? 0) - quantity));
      for (const pack of openable(unit, units.filter((row) => row.itemId === unit.itemId))) {
        if (left <= 1e-9) break;
        const contents = pack.factorialValue / unit.factorialValue;
        const open = Math.min(Math.floor(heldBy.get(pack.id) ?? 0), Math.ceil(left / contents - 1e-9));
        heldBy.set(pack.id, (heldBy.get(pack.id) ?? 0) - open);
        left -= open * contents;
      }
      if (left > 1e-9) {
        const line = stockLines.find((l) => l.itemUnitId === itemUnitId)!;
        throw new BusinessError("LUBBAY_SALE_SHORT", `The site holds ${round(quantity - left)} ${line.unitCode} of ${line.name} (packs opened included), not ${quantity}`);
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
          { saleNo: { contains: query.search } }, { customerName: { contains: query.search } }, { plate: { contains: query.search } },
          { client: { name: { contains: query.search } } }, { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBaySale.findMany({ ...paginationArgs(query), where, select: saleSelect, orderBy: [{ saleDate: "desc" }, { createdAt: "desc" }] }),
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
    };
  }

  private lineData(checked: Awaited<ReturnType<LubBaySales["checked"]>>) {
    return checked.lines.map(({ name: _n, unitCode: _u, ...line }) => line);
  }

  async create(body: SaleBody, actor: AuthUser) {
    const site = await this.siteFor(body.siteId, actor);
    if (site.status !== "active") throw new BusinessError("LUBBAY_SITE_INACTIVE", `${site.name} is switched off`);
    const checked = await this.checked(body, body.siteId);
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
    const checked = await this.checked(body, body.siteId);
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

  /** Takes each product line off the site's stock, opening packs of the same item when its own unit runs out. */
  async approve(id: string, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_SALE");
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBaySale.updateMany({ where: { id, status: "draft" }, data: { status: "approved", approvedBy: userId, approvedAt: new Date() } });
      if (!claimed.count) throw new BusinessError("LUBBAY_SALE_NOT_DRAFT", "Only a sale waiting for approval can be approved");
      const sale = await tx.lubBaySale.findUniqueOrThrow({
        where: { id },
        select: { siteId: true, lines: { where: { isService: false }, select: { id: true, itemId: true, itemUnitId: true, quantity: true, item: { select: { name: true } }, itemUnit: { select: { factorialValue: true, unit: { select: { code: true } } } } } } },
      });
      const place: Place = { siteId: sale.siteId };
      for (const line of sale.lines) {
        let left = D(line.quantity);
        /** Sells what it can off one batch; returns what it took. */
        const sell = async (batchId: string, available: Prisma.Decimal) => {
          const take = minOf(left, available);
          if (take.lessThanOrEqualTo(0) || !(await takeFrom(tx, place, batchId, take))) return D(0);
          await tx.lubBaySalePick.create({ data: { lineId: line.id, batchId, quantity: take } });
          await tx.lubBayStockMove.create({ data: { level: "site", siteId: sale.siteId, itemId: line.itemId, batchId, kind: "sale", quantity: take.negated(), saleId: id, createdBy: userId } });
          left = left.sub(take);
          return take;
        };
        for (const row of await heldAt(tx, place, { itemUnitIds: [line.itemUnitId] })) {
          if (left.lessThanOrEqualTo(0)) break;
          await sell(row.batchId, row.quantity);
        }
        if (left.greaterThan(0)) left = await this.openPacks(tx, place, line, left, id, userId, sell);
        if (left.greaterThan(0)) {
          throw new BusinessError("LUBBAY_SALE_SHORT", `The site no longer holds enough ${line.item.name} (${line.itemUnit.unit.code}): ${left.toString()} short`);
        }
      }
    });
    return this.find(id);
  }

  /**
   * Opens packs of the same item, one at a time, smallest first and soonest
   * expiry first, until the line is covered. Each opening is two ledger rows:
   * the pack out, its contents in — on a batch of the smaller unit that
   * remembers the pack it came from, at the pack's cost shared out.
   */
  private async openPacks(
    tx: Db, place: Place,
    line: { id: string; itemId: string; itemUnitId: string; itemUnit: { factorialValue: number } },
    needed: Prisma.Decimal, saleId: string, userId: string,
    sell: (batchId: string, available: Prisma.Decimal) => Promise<Prisma.Decimal>,
  ) {
    let left = needed;
    const siblings = await tx.itemUnit.findMany({ where: { itemId: line.itemId }, select: { id: true, factorialValue: true } });
    const packs = openable({ id: line.itemUnitId, factorialValue: line.itemUnit.factorialValue }, siblings);
    for (const pack of packs) {
      const contents = pack.factorialValue / line.itemUnit.factorialValue;
      for (const held of await heldAt(tx, place, { itemUnitIds: [pack.id] })) {
        while (left.greaterThan(0) && held.quantity.greaterThanOrEqualTo(1)) {
          if (!(await takeFrom(tx, place, held.batchId, D(1)))) break;
          held.quantity = held.quantity.sub(1);
          const opened = await tx.lubBayBatch.findFirst({ where: { parentBatchId: held.batchId, itemUnitId: line.itemUnitId }, select: { id: true, itemId: true } })
            ?? await tx.lubBayBatch.create({
              data: {
                origin: "packOpen", parentBatchId: held.batchId, itemId: line.itemId, itemUnitId: line.itemUnitId,
                expirationDate: held.expirationDate, reference: held.reference, lotNumber: held.lotNumber,
                unitCost: held.unitCost === null ? null : held.unitCost.div(contents).toDecimalPlaces(4),
                // Never at central: it only exists once opened at a site.
                received: 0, onHand: 0,
              },
              select: { id: true, itemId: true },
            });
          const base = { level: "site" as const, siteId: place.siteId, itemId: line.itemId, saleId, createdBy: userId };
          await tx.lubBayStockMove.create({ data: { ...base, batchId: held.batchId, kind: "packOpenOut", quantity: D(-1) } });
          await putOn(tx, place, opened, D(contents));
          await tx.lubBayStockMove.create({ data: { ...base, batchId: opened.id, kind: "packOpenIn", quantity: D(contents) } });
          const taken = await sell(opened.id, D(contents));
          if (taken.lessThanOrEqualTo(0)) break;
          left = left.sub(taken);
        }
        if (left.lessThanOrEqualTo(0)) return left;
      }
    }
    return left;
  }

  /**
   * A draft is simply dropped. An approved sale (an approver's call) gives
   * its goods back to the batches they came from; a pack opened for it stays
   * open — its contents are back on the shelf in the smaller unit.
   */
  async cancel(id: string, reason: string, actor: AuthUser) {
    const sale = await this.find(id, actor);
    if (sale.status === "approved") await assertApprover(this.db, actor.userId, "LUBBAY_SALE");
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBaySale.updateMany({
        where: { id, status: sale.status === "approved" ? "approved" : "draft" },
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
