import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { isSiteBound, seesEverySite, type AuthUser } from "../../shared/auth/context-user.js";
import { assignedTo, D, day, itemRef, presentItem, unitRef, userName, type Db } from "./lubbay-shared.js";
import type { ListQuery, ReturnBody } from "./lubbay.schema.js";

/** Raising and sending a return: head office for any site, otherwise someone assigned to it. */
/** A pack count in litres (pieces), to 2 decimals. */
const litres = (packs: Prisma.Decimal | number, factor: number) => Math.round(Number(packs) * factor * 100) / 100;

async function worksFor(db: Db, actor: AuthUser, siteId: string) {
  return seesEverySite(actor) || assignedTo(db, actor, siteId);
}

const returnSelect = {
  id: true, returnNo: true, reason: true, status: true, sentAt: true, receivedAt: true,
  cancelledAt: true, cancelReason: true, createdAt: true,
  transfer: { select: { id: true, transferNo: true, receivedAt: true } },
  site: { select: { id: true, name: true, address: true } },
  creator: userName, sender: userName, receiver: userName, canceller: userName,
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true, transferLineId: true, quantity: true, factor: true, baseQuantity: true, reason: true, receivedQuantity: true,
      item: itemRef, itemUnit: unitRef,
      picks: {
        orderBy: { id: "asc" },
        select: {
          id: true, quantity: true, received: true,
          batch: { select: { id: true, expirationDate: true, lotNumber: true, reference: true } },
        },
      },
    },
  },
} satisfies Prisma.LubBayTransferReturnSelect;

function present({ lines, ...row }: Prisma.LubBayTransferReturnGetPayload<{ select: typeof returnSelect }>) {
  return {
    ...row,
    lines: lines.map(({ item, quantity, baseQuantity, receivedQuantity, picks, ...line }) => ({
      ...line,
      item: presentItem(item),
      quantity: Number(quantity),
      baseQuantity: Number(baseQuantity),
      receivedQuantity: receivedQuantity === null ? null : Number(receivedQuantity),
      picks: picks.map(({ batch, quantity: picked, received, ...pick }) => ({
        ...pick,
        quantity: Number(picked),
        received: received === null ? null : Number(received),
        batch: { id: batch.id, expirationDate: day(batch.expirationDate), lotNumber: batch.lotNumber, receiptNo: batch.reference },
      })),
    })),
  };
}

/** Returns that still count against a transfer line: all but the cancelled. */
const LIVE = ["pending", "sent", "received"] as const;

/**
 * A site sending back what a received transfer brought — the whole transfer
 * or some of its lines, each with a reason (rule of 2026-12-10).
 *
 *   pending   raised by the site; nothing has moved, it can still change
 *   sent      off the site, in transit: the site no longer holds it, central not yet
 *   received  central said what arrived; that is back on its batches. Anything
 *             short is written down (returnShort), not hidden.
 *   cancelled by the site before central received it; a sent return comes back to the site
 *
 * Nothing goes back into central stock by itself: central must receive it.
 * A line returns at most what its transfer line delivered, less what earlier
 * returns took. It leaves the site from the batches that transfer brought
 * first (their expiry and cost go back with them), then — if some were sold
 * meanwhile — from the same pack's other batches at the site, soonest expiry first.
 */
export class LubBayTransferReturns {
  constructor(private db: PrismaClient) {}

  async list(query: ListQuery, actor: AuthUser) {
    const siteId = isSiteBound(actor) ? (actor.siteId ?? "none") : query.siteId;
    const where: Prisma.LubBayTransferReturnWhereInput = {
      createdAt: { gte: query.startDate, lte: query.endDate },
      ...(siteId ? { siteId } : {}),
      ...(query.status ? { status: query.status as never } : {}),
      ...(query.search ? {
        OR: [
          { returnNo: { contains: query.search } },
          { transfer: { transferNo: { contains: query.search } } },
          { site: { name: { contains: query.search } } },
          { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBayTransferReturn.findMany({ ...paginationArgs(query), where, select: returnSelect, orderBy: sortedBy("LubBayTransferReturn", query, [{ createdAt: "desc" }])}),
      this.db.lubBayTransferReturn.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  async find(id: string, actor?: AuthUser) {
    const row = await this.db.lubBayTransferReturn.findUnique({ where: { id }, select: returnSelect });
    if (!row || (actor && isSiteBound(actor) && actor.siteId !== row.site.id)) throw new NotFoundError("Transfer return");
    return present(row);
  }

  /**
   * The received transfers someone may start a return from: at their own site
   * or a site they are assigned to, newest first — for "New return".
   */
  async startable(actor: AuthUser, search?: string) {
    // Head office: every site. Others: their own site, and those they are assigned to.
    const assigned = await this.db.userSites.findMany({ where: { userId: actor.userId, status: "active" }, select: { siteId: true } });
    const siteIds = [...new Set([...(actor.siteId ? [actor.siteId] : []), ...(isSiteBound(actor) ? [] : assigned.map((a) => a.siteId))])];
    if (!seesEverySite(actor) && !siteIds.length) return [];
    const rows = await this.db.lubBayTransfer.findMany({
      where: {
        status: "received", ...(seesEverySite(actor) ? {} : { siteId: { in: siteIds } }),
        ...(search ? { OR: [{ transferNo: { contains: search } }, { lines: { some: { item: { name: { contains: search } } } } }] } : {}),
      },
      orderBy: { receivedAt: "desc" }, take: 200,
      select: {
        id: true, transferNo: true, receivedAt: true, site: { select: { id: true, name: true } },
        lines: { orderBy: { id: "asc" }, select: { quantity: true, factor: true, baseQuantity: true, receivedQuantity: true, item: { select: { name: true, baseUnit: { select: { code: true } } } }, itemUnit: unitRef } },
      },
    });
    return rows.map((row) => ({
      id: row.id, transferNo: row.transferNo, receivedAt: row.receivedAt, site: row.site,
      // In litres (pieces): all of the line when all of it arrived.
      lines: row.lines.map((line) => ({
        item: line.item.name, unit: line.itemUnit.unit.code, baseCode: line.item.baseUnit?.code ?? "L",
        received: line.receivedQuantity === null || line.receivedQuantity.equals(line.quantity) ? Number(line.baseQuantity) : litres(line.receivedQuantity, line.factor),
      })),
    }));
  }

  /**
   * What each line of a received transfer can still go back, in packs — for
   * the Return form: received, less what live returns already took.
   */
  async returnable(transferId: string, actor: AuthUser, db: Db = this.db, exceptReturnId?: string) {
    const transfer = await db.lubBayTransfer.findUnique({
      where: { id: transferId },
      select: {
        id: true, transferNo: true, status: true, siteId: true, site: { select: { name: true } },
        lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, itemUnitId: true, factor: true, quantity: true, receivedQuantity: true, item: itemRef, itemUnit: unitRef } },
      },
    });
    if (!transfer || (isSiteBound(actor) && actor.siteId !== transfer.siteId)) throw new NotFoundError("Transfer");
    const taken = await db.lubBayTransferReturnLine.groupBy({
      by: ["transferLineId"],
      where: {
        transferLineId: { in: transfer.lines.map((line) => line.id) },
        return: { status: { in: [...LIVE] }, ...(exceptReturnId ? { id: { not: exceptReturnId } } : {}) },
      },
      _sum: { quantity: true },
    });
    return {
      transfer,
      lines: transfer.lines.map((line) => {
        const received = D(line.receivedQuantity ?? 0);
        const returned = D(taken.find((row) => row.transferLineId === line.id)?._sum.quantity ?? 0);
        return { ...line, received, returned, left: received.sub(returned) };
      }),
    };
  }

  /** The Return form's starting point: a received transfer's lines with what can still go back. */
  async options(transferId: string, actor: AuthUser) {
    const { transfer, lines } = await this.returnable(transferId, actor);
    return {
      transfer: { id: transfer.id, transferNo: transfer.transferNo, status: transfer.status, site: { id: transfer.siteId, name: transfer.site.name } },
      lines: lines.map((line) => ({
        // In litres (pieces), as typed and shown since 2026-12-23.
        transferLineId: line.id, item: presentItem(line.item), itemUnit: line.itemUnit, factor: line.factor,
        sent: litres(line.quantity, line.factor), received: litres(line.received, line.factor), returned: litres(line.returned, line.factor), returnable: litres(line.left, line.factor),
      })),
    };
  }

  private async checked(db: Db, body: ReturnBody, actor: AuthUser, exceptReturnId?: string) {
    const { transfer, lines } = await this.returnable(body.transferId, actor, db, exceptReturnId);
    if (transfer.status !== "received") {
      throw new BusinessError("LUBBAY_RETURN_NOT_RECEIVED", `${transfer.transferNo} is ${transfer.status}: only a received transfer can be returned`);
    }
    if (!(await worksFor(db, actor, transfer.siteId))) {
      throw forbidden(`Only head office or someone assigned to ${transfer.site.name} can return its transfers`);
    }
    const seen = new Set<string>();
    return {
      transfer,
      lines: body.lines.map((typed, index) => {
        const line = lines.find((row) => row.id === typed.transferLineId);
        if (!line) throw new BusinessError("LUBBAY_RETURN_LINE", `Line ${index + 1} is not on ${transfer.transferNo}`);
        if (seen.has(line.id)) throw new BusinessError("LUBBAY_RETURN_LINE", `${line.item.name} (${line.itemUnit.unit.code}) is listed twice`);
        seen.add(line.id);
        // Typed in litres, sent as litres ÷ factor: compared in litres; all that is left is exactly the rest.
        const wanted = litres(D(typed.quantity), line.factor), left = litres(line.left, line.factor);
        if (wanted > left) {
          const code = line.item.baseUnit?.code ?? "L";
          throw new BusinessError("LUBBAY_RETURN_TOO_MUCH",
            `${line.item.name} (${line.itemUnit.unit.code}): ${litres(line.received, line.factor)} ${code} arrived, ${litres(line.returned, line.factor)} ${code} already returned — at most ${left} ${code} can go back`);
        }
        const quantity = wanted === left ? line.left : D(typed.quantity).toDecimalPlaces(6);
        return {
          transferLineId: line.id, itemId: line.itemId, itemUnitId: line.itemUnitId, quantity, factor: line.factor,
          baseQuantity: quantity.mul(line.factor).toDecimalPlaces(2), reason: typed.reason ?? null,
        };
      }),
    };
  }

  async create(body: ReturnBody, actor: AuthUser) {
    const id = await this.db.$transaction(async (tx) => {
      const { transfer, lines } = await this.checked(tx, body, actor);
      const returnNo = await nextDocumentNumber(tx, { name: "lubbay-transfer-return", period: currentPeriod(), prefix: "LBR" });
      const row = await tx.lubBayTransferReturn.create({
        data: { returnNo, transferId: transfer.id, siteId: transfer.siteId, reason: body.reason, createdBy: actor.userId, lines: { create: lines } },
        select: { id: true },
      });
      return row.id;
    }, { isolationLevel: "Serializable" });
    return this.find(id);
  }

  async update(id: string, body: ReturnBody, actor: AuthUser) {
    const current = await this.find(id, actor);
    if (current.status !== "pending") throw new BusinessError("LUBBAY_RETURN_LOCKED", `${current.returnNo} is ${current.status} and can no longer change`);
    if (body.transferId !== current.transfer.id) throw new BusinessError("LUBBAY_RETURN_LOCKED", `${current.returnNo} returns ${current.transfer.transferNo}; raise a new return for another transfer`);
    await this.db.$transaction(async (tx) => {
      const { lines } = await this.checked(tx, body, actor, id);
      const claimed = await tx.lubBayTransferReturn.updateMany({ where: { id, status: "pending" }, data: { reason: body.reason } });
      if (!claimed.count) throw new BusinessError("LUBBAY_RETURN_LOCKED", `${current.returnNo} was sent meanwhile`);
      await tx.lubBayTransferReturnLine.deleteMany({ where: { returnId: id } });
      await tx.lubBayTransferReturnLine.createMany({ data: lines.map((line) => ({ ...line, returnId: id })) });
    }, { isolationLevel: "Serializable" });
    return this.find(id);
  }

  /** The site sends it: the goods leave the site and are in transit to central. */
  async send(id: string, actor: AuthUser) {
    const current = await this.find(id, actor);
    if (!(await worksFor(this.db, actor, current.site.id))) throw forbidden(`Only head office or someone assigned to ${current.site.name} can send this return`);
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayTransferReturn.updateMany({
        where: { id, status: "pending" }, data: { status: "sent", sentBy: actor.userId, sentAt: new Date() },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_RETURN_NOT_PENDING", "Only a pending return can be sent");
      const siteId = current.site.id;
      for (const line of current.lines) {
        // The batches this transfer line brought, in the order they came, then the pack's other batches here, soonest expiry first.
        const brought = await tx.lubBayTransferPick.findMany({
          where: { lineId: line.transferLineId, received: { gt: 0 } }, orderBy: { id: "asc" }, select: { batchId: true },
        });
        const held = await tx.lubBaySiteStock.findMany({
          where: { siteId, quantity: { gt: 0 }, batch: { itemUnitId: line.itemUnit.id } },
          select: { batchId: true, quantity: true, batch: { select: { expirationDate: true, createdAt: true } } },
        });
        const own = brought.map((pick) => pick.batchId);
        const order = [
          ...own.filter((batchId, at) => own.indexOf(batchId) === at).flatMap((batchId) => held.filter((row) => row.batchId === batchId)),
          ...held.filter((row) => !own.includes(row.batchId)).sort((a, b) =>
            (a.batch.expirationDate?.getTime() ?? Infinity) - (b.batch.expirationDate?.getTime() ?? Infinity)
            || a.batch.createdAt.getTime() - b.batch.createdAt.getTime()),
        ];
        let left = D(line.baseQuantity);
        for (const row of order) {
          if (left.lessThanOrEqualTo(0)) break;
          const take = minOf(left, D(row.quantity));
          // Conditional, so a sale approved meanwhile never drives the site below zero.
          const taken = await tx.lubBaySiteStock.updateMany({
            where: { siteId, batchId: row.batchId, quantity: { gte: take } }, data: { quantity: { decrement: take } },
          });
          if (!taken.count) continue;
          await tx.lubBayTransferReturnPick.create({ data: { lineId: line.id, batchId: row.batchId, quantity: take } });
          await tx.lubBayStockMove.create({
            data: { level: "site", siteId, itemId: line.item.id, batchId: row.batchId, kind: "returnOut", quantity: take.negated(), transferReturnId: id, createdBy: actor.userId },
          });
          left = left.sub(take);
        }
        if (left.greaterThan(0)) {
          throw new BusinessError("LUBBAY_SHORT",
            `${current.site.name} no longer holds enough ${line.item.name} (${line.itemUnit.unit.code}) to send back: ${left.toDecimalPlaces(2).toString()} ${line.item.baseUnit?.code ?? "L"} short. Change the return first.`);
        }
      }
    });
    return this.find(id);
  }

  /** Central says what arrived, per line in packs; that goes back on the batches it left the site from. */
  async receive(id: string, body: { lines: Array<{ lineId: string; receivedQuantity: number }> }, actor: AuthUser) {
    if (isSiteBound(actor)) throw forbidden("A return is received at central, not at a site");
    const current = await this.find(id);
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayTransferReturn.updateMany({
        where: { id, status: "sent" }, data: { status: "received", receivedBy: actor.userId, receivedAt: new Date() },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_RETURN_NOT_SENT", "Only a sent return can be received");
      for (const line of current.lines) {
        const typed = body.lines.find((row) => row.lineId === line.id);
        if (!typed) throw new BusinessError("LUBBAY_RECEIVE_INCOMPLETE", `Say what arrived of ${line.item.name}`);
        const got = D(typed.receivedQuantity).mul(line.factor).toDecimalPlaces(2);
        if (got.greaterThan(line.baseQuantity)) {
          throw new BusinessError("LUBBAY_RECEIVE_TOO_MUCH", `${line.item.name}: ${line.baseQuantity.toString()} ${line.item.baseUnit?.code ?? "L"} were sent back, so no more than that can arrive`);
        }
        await tx.lubBayTransferReturnLine.update({ where: { id: line.id }, data: { receivedQuantity: got.equals(line.baseQuantity) ? line.quantity : D(typed.receivedQuantity).toDecimalPlaces(6) } });
        let left = got;
        for (const pick of line.picks) {
          const got = minOf(left, D(pick.quantity));
          left = left.sub(got);
          await tx.lubBayTransferReturnPick.update({ where: { id: pick.id }, data: { received: got } });
          if (got.greaterThan(0)) {
            await tx.lubBayBatch.update({ where: { id: pick.batch.id }, data: { onHand: { increment: got } } });
            await tx.lubBayStockMove.create({
              data: { level: "central", itemId: line.item.id, batchId: pick.batch.id, kind: "returnIn", quantity: got, transferReturnId: id, createdBy: actor.userId },
            });
          }
          const short = D(pick.quantity).sub(got);
          if (short.greaterThan(0)) {
            await tx.lubBayStockMove.create({
              data: { level: "central", itemId: line.item.id, batchId: pick.batch.id, kind: "returnShort", quantity: short.negated(), transferReturnId: id, createdBy: actor.userId },
            });
          }
        }
      }
    });
    return this.find(id);
  }

  /** The site withdraws it before central receives it. A sent return's goods come back to the site, on the batches they left. */
  async cancel(id: string, reason: string, actor: AuthUser) {
    const current = await this.find(id, actor);
    // Site staff of that site, or head office.
    if (isSiteBound(actor) && !(await assignedTo(this.db, actor, current.site.id))) {
      throw forbidden(`Only someone assigned to ${current.site.name} can cancel this return`);
    }
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayTransferReturn.updateMany({
        where: { id, status: current.status === "sent" ? "sent" : "pending" },
        data: { status: "cancelled", cancelledBy: actor.userId, cancelledAt: new Date(), cancelReason: reason },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_RETURN_DONE", `${current.returnNo} is ${current.status} and can no longer be cancelled`);
      if (current.status !== "sent") return;
      for (const line of current.lines) {
        for (const pick of line.picks) {
          await tx.lubBaySiteStock.update({
            where: { siteId_batchId: { siteId: current.site.id, batchId: pick.batch.id } }, data: { quantity: { increment: pick.quantity } },
          });
          // The way out, undone: the ledger keeps both rows.
          await tx.lubBayStockMove.create({
            data: { level: "site", siteId: current.site.id, itemId: line.item.id, batchId: pick.batch.id, kind: "returnOut", quantity: D(pick.quantity), transferReturnId: id, createdBy: actor.userId },
          });
        }
      }
    });
    return this.find(id);
  }
}

function minOf(a: Prisma.Decimal, b: Prisma.Decimal) {
  return a.lessThan(b) ? a : b;
}
