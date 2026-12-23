import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { siteSells } from "../sites/site-items.js";
import { assertApprover, D, day, tellApprovers, itemRef, presentItem, resolveLines, unitRef, userName, type Db } from "./lubbay-shared.js";
import type { ListQuery, ReceiveBody, TransferBody } from "./lubbay.schema.js";
import { claimForTransfer } from "./lubbay-requisitions.js";
import { notify, siteUsersWithPermission } from "../notices/notices.js";

const link = (id: string) => `/lubbay/transfers?open=${id}`;

const transferSelect = {
  id: true, transferNo: true, note: true, status: true, approvedAt: true, receivedAt: true,
  cancelledAt: true, cancelReason: true, createdAt: true,
  site: { select: { id: true, name: true, address: true } },
  requisition: { select: { id: true, requisitionNo: true } },
  creator: userName, approver: userName, receiver: userName, canceller: userName,
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true, quantity: true, factor: true, baseQuantity: true, receivedQuantity: true,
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
} satisfies Prisma.LubBayTransferSelect;

function present({ lines, ...row }: Prisma.LubBayTransferGetPayload<{ select: typeof transferSelect }>) {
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
        batch: {
          id: batch.id, expirationDate: day(batch.expirationDate),
          lotNumber: batch.lotNumber, receiptNo: batch.reference,
        },
      })),
    })),
  };
}

/** Whether this person works at the site: their home site, or one they are assigned to. */
async function assignedTo(db: Db, actor: AuthUser, siteId: string) {
  if (actor.siteId === siteId) return true;
  return Boolean(await db.userSites.findFirst({ where: { userId: actor.userId, siteId, status: "active" }, select: { id: true } }));
}

/**
 * Central sending stock to a LubBay site. There is no requisition: central
 * decides what goes. A transfer is raised `pending`; an approver approves it,
 * which takes the goods off central batch by batch, soonest expiry first; it
 * then waits at the site until someone assigned there receives it, saying
 * what really arrived. Anything short is written down, not hidden.
 */
export class LubBayTransfers {
  constructor(private db: PrismaClient) {}

  async list(query: ListQuery, actor: AuthUser) {
    // Site staff see their own site's transfers and nothing else.
    const siteId = isSiteBound(actor) ? (actor.siteId ?? "none") : query.siteId;
    const where: Prisma.LubBayTransferWhereInput = {
      createdAt: { gte: query.startDate, lte: query.endDate },
      ...(siteId ? { siteId } : {}),
      ...(query.status ? { status: query.status as never } : {}),
      ...(query.search ? {
        OR: [
          { transferNo: { contains: query.search } },
          { site: { name: { contains: query.search } } },
          { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBayTransfer.findMany({ ...paginationArgs(query), where, select: transferSelect, orderBy: sortedBy("LubBayTransfer", query, [{ createdAt: "desc" }])}),
      this.db.lubBayTransfer.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  async find(id: string, actor?: AuthUser) {
    const row = await this.db.lubBayTransfer.findUnique({ where: { id }, select: transferSelect });
    if (!row || (actor && isSiteBound(actor) && actor.siteId !== row.site.id)) throw new NotFoundError("Transfer");
    return present(row);
  }

  /** What central holds on each pack, in the base measure (120 L on 12X1L). A pack is sent from its own stock only. */
  private async available(db: Db, itemUnitIds: string[]) {
    const rows = await db.lubBayBatch.groupBy({
      by: ["itemUnitId"], where: { itemUnitId: { in: itemUnitIds }, onHand: { gt: 0 } }, _sum: { onHand: true },
    });
    return new Map(rows.map((row) => [row.itemUnitId, D(row._sum.onHand ?? 0)]));
  }

  private async checked(body: TransferBody, db: Db = this.db) {
    const site = await db.tblSite.findUnique({ where: { id: body.siteId }, select: { name: true, status: true } });
    if (!site) throw new NotFoundError("Site");
    if (site.status !== "active") throw new BusinessError("LUBBAY_SITE_INACTIVE", `${site.name} is switched off`);
    const lines = await resolveLines(db, body.lines);
    for (const line of lines) {
      if (!(await siteSells(db, body.siteId, line.itemId))) {
        throw new BusinessError("LUBBAY_SITE_DOES_NOT_SELL",
          `${site.name} does not sell ${line.name}. Add its Class or Item to the site's "Sells" list on the PSS page first.`);
      }
    }
    // Asked here so a transfer that cannot be filled is not raised at all;
    // approval checks again, against the stock as it is then.
    // Per pack, in the base measure: cartons are sent from their own pack, never made up from another.
    const totals = new Map<string, Prisma.Decimal>();
    for (const line of lines) totals.set(line.itemUnitId, (totals.get(line.itemUnitId) ?? D(0)).add(line.baseQuantity));
    const stock = await this.available(db, [...totals.keys()]);
    for (const [itemUnitId, wanted] of totals) {
      const have = stock.get(itemUnitId) ?? D(0);
      if (have.lessThan(wanted)) {
        const line = lines.find((row) => row.itemUnitId === itemUnitId)!;
        throw new BusinessError("LUBBAY_SHORT",
          `Central holds ${have.toDecimalPlaces(2).toString()} ${line.baseCode} of ${line.name} (${line.unitCode}), not ${wanted.toDecimalPlaces(2).toString()} ${line.baseCode}`);
      }
    }
    return lines.map((line) => ({
      itemId: line.itemId, itemUnitId: line.itemUnitId, quantity: line.quantity, factor: line.factor, baseQuantity: line.baseQuantity,
    }));
  }

  /**
   * A new transfer: typed directly, or made from an approved requisition —
   * then it carries exactly the approved quantities, whatever lines were sent,
   * and the requisition is transferred (one requisition, one transfer).
   */
  async create(body: TransferBody, userId: string) {
    const id = await this.db.$transaction(async (tx) => {
      const fromRequisition = body.requisitionId ? await claimForTransfer(tx, body.requisitionId, body.siteId) : null;
      const lines = await this.checked(fromRequisition ? { ...body, lines: fromRequisition } : body, tx);
      const transferNo = await nextDocumentNumber(tx, { name: "lubbay-transfer", period: currentPeriod(), prefix: "TO" });
      const row = await tx.lubBayTransfer.create({
        data: { transferNo, siteId: body.siteId, note: body.note ?? null, requisitionId: body.requisitionId ?? null, createdBy: userId, lines: { create: lines } },
        select: { id: true, site: { select: { name: true } } },
      });
      await tellApprovers(tx, "LUBBAY_TRANSFER", {
        title: `${transferNo} to ${row.site.name} waits for approval`,
        description: `${lines.length} line${lines.length === 1 ? "" : "s"} to send from central${body.note ? ` — ${body.note}` : ""}.`,
        link: link(row.id), createdBy: userId,
      });
      return row.id;
    });
    return this.find(id);
  }

  async update(id: string, body: TransferBody) {
    const current = await this.find(id);
    if (current.status !== "pending") throw new BusinessError("LUBBAY_TRANSFER_LOCKED", `${current.transferNo} is ${current.status} and can no longer change`);
    // Made from a requisition: it sends what was approved, to that site — only the note changes.
    if (current.requisition) {
      await this.db.lubBayTransfer.update({ where: { id }, data: { note: body.note ?? null } });
      return this.find(id);
    }
    const lines = await this.checked(body);
    await this.db.$transaction(async (tx) => {
      await tx.lubBayTransferLine.deleteMany({ where: { transferId: id } });
      await tx.lubBayTransfer.update({
        where: { id }, data: { siteId: body.siteId, note: body.note ?? null, lines: { create: lines } },
      });
    });
    return this.find(id);
  }

  /**
   * Takes the goods off central, soonest expiry first, and sends them to the
   * site — from batches of the line's own unit only: cartons from cartons.
   */
  async approve(id: string, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_TRANSFER");
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayTransfer.updateMany({
        where: { id, status: "pending" }, data: { status: "approved", approvedBy: userId, approvedAt: new Date() },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_TRANSFER_NOT_PENDING", "Only a pending transfer can be approved");
      const transfer = await tx.lubBayTransfer.findUniqueOrThrow({
        where: { id }, select: { transferNo: true, siteId: true, createdBy: true, site: { select: { name: true } }, requisition: { select: { createdBy: true } } },
      });
      await notify(tx, {
        type: "LUBBAY_TRANSFER", title: `${transfer.transferNo} is on its way to ${transfer.site.name}`,
        description: "Approved at central: receive it when it arrives, saying what came.", link: link(id), createdBy: userId,
        // The site that receives it, who asked for it, and who wrote it.
        userIds: [
          ...(await siteUsersWithPermission(tx, transfer.siteId, ["lubbay.transfers.receive", "lubbay.transfers.manage"])),
          ...(transfer.requisition ? [transfer.requisition.createdBy] : []), transfer.createdBy,
        ],
      });
      const lines = await tx.lubBayTransferLine.findMany({
        where: { transferId: id }, include: { item: { select: { name: true, baseUnit: { select: { code: true } } } }, itemUnit: { select: { unit: { select: { code: true } } } } },
      });
      for (const line of lines) {
        const batches = (await tx.lubBayBatch.findMany({
          where: { itemUnitId: line.itemUnitId, onHand: { gt: 0 } },
          select: { id: true, onHand: true, expirationDate: true, createdAt: true },
        })).sort((a, b) =>
          // Soonest expiry first; undated last; then the oldest delivery.
          (a.expirationDate?.getTime() ?? Infinity) - (b.expirationDate?.getTime() ?? Infinity)
          || a.createdAt.getTime() - b.createdAt.getTime());
        // Picked in the base measure, as stock is held.
        let left = D(line.baseQuantity);
        for (const batch of batches) {
          if (left.lessThanOrEqualTo(0)) break;
          const take = minOf(left, D(batch.onHand));
          // Conditional, so stock taken by another approval meanwhile is never driven below zero.
          const taken = await tx.lubBayBatch.updateMany({
            where: { id: batch.id, onHand: { gte: take } }, data: { onHand: { decrement: take } },
          });
          if (!taken.count) continue;
          await tx.lubBayTransferPick.create({ data: { lineId: line.id, batchId: batch.id, quantity: take } });
          await tx.lubBayStockMove.create({
            data: { level: "central", itemId: line.itemId, batchId: batch.id, kind: "transferOut", quantity: take.negated(), transferId: id, createdBy: userId },
          });
          left = left.sub(take);
        }
        if (left.greaterThan(0)) {
          throw new BusinessError("LUBBAY_SHORT",
            `Central no longer holds enough ${line.item.name} (${line.itemUnit.unit.code}): ${left.toDecimalPlaces(2).toString()} ${line.item.baseUnit?.code ?? "L"} short. Change the transfer or receive more stock first.`);
        }
      }
    });
    return this.find(id);
  }

  /** The site says what arrived, line by line, in the pack each line was sent in; stock takes it in the base measure. */
  async receive(id: string, body: ReceiveBody, actor: AuthUser) {
    const transfer = await this.find(id);
    if (!(await assignedTo(this.db, actor, transfer.site.id))) {
      throw forbidden(`Only someone assigned to ${transfer.site.name} can receive this transfer`);
    }
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayTransfer.updateMany({
        where: { id, status: "approved" }, data: { status: "received", receivedBy: actor.userId, receivedAt: new Date() },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_TRANSFER_NOT_APPROVED", "Only an approved transfer waiting at the site can be received");
      for (const line of transfer.lines) {
        const typed = body.lines.find((row) => row.lineId === line.id);
        if (!typed) throw new BusinessError("LUBBAY_RECEIVE_INCOMPLETE", `Say what arrived of ${line.item.name}`);
        // Typed in litres (pieces), sent as litres ÷ factor; compared and moved in litres.
        const got = D(typed.receivedQuantity).mul(line.factor).toDecimalPlaces(2);
        if (got.greaterThan(line.baseQuantity)) {
          throw new BusinessError("LUBBAY_RECEIVE_TOO_MUCH", `${line.item.name}: ${line.baseQuantity.toString()} ${line.item.baseUnit?.code ?? "L"} were sent, so no more than that can arrive`);
        }
        await tx.lubBayTransferLine.update({ where: { id: line.id }, data: { receivedQuantity: got.equals(line.baseQuantity) ? line.quantity : D(typed.receivedQuantity).toDecimalPlaces(6) } });
        let left = got;
        // What arrived fills the batches in the order they were picked — soonest expiry first.
        for (const pick of line.picks) {
          const got = minOf(left, D(pick.quantity));
          left = left.sub(got);
          await tx.lubBayTransferPick.update({ where: { id: pick.id }, data: { received: got } });
          if (got.greaterThan(0)) {
            await tx.lubBaySiteStock.upsert({
              where: { siteId_batchId: { siteId: transfer.site.id, batchId: pick.batch.id } },
              create: { siteId: transfer.site.id, batchId: pick.batch.id, itemId: line.item.id, quantity: got },
              update: { quantity: { increment: got } },
            });
            await tx.lubBayStockMove.create({
              data: { level: "site", siteId: transfer.site.id, itemId: line.item.id, batchId: pick.batch.id, kind: "transferIn", quantity: got, transferId: id, createdBy: actor.userId },
            });
          }
          const short = D(pick.quantity).sub(got);
          if (short.greaterThan(0)) {
            await tx.lubBayStockMove.create({
              data: { level: "site", siteId: transfer.site.id, itemId: line.item.id, batchId: pick.batch.id, kind: "transferShort", quantity: short.negated(), transferId: id, createdBy: actor.userId },
            });
          }
        }
      }
      const short = body.lines.some((row) => row.receivedQuantity < transfer.lines.find((line) => line.id === row.lineId)!.quantity);
      await notify(tx, {
        type: "LUBBAY_TRANSFER", title: `${transfer.transferNo} received at ${transfer.site.name}`,
        description: short ? "Less arrived than was sent: see the lines." : "Everything sent arrived.", link: link(id), createdBy: actor.userId,
        userIds: [transfer.creator.id, ...(transfer.approver ? [transfer.approver.id] : [])],
      });
    });
    return this.find(id);
  }

  /**
   * A pending transfer is simply dropped. An approved one, not yet received,
   * puts its goods back on the batches they came from — that is an
   * approver's call, since it undoes one.
   */
  async cancel(id: string, reason: string, actor: AuthUser) {
    const transfer = await this.find(id);
    if (transfer.status === "approved") await assertApprover(this.db, actor.userId, "LUBBAY_TRANSFER");
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayTransfer.updateMany({
        // The status read above, exactly: if it moved meanwhile, nothing is cancelled
        // on a stale view — an approval in between would leave its stock unreturned.
        where: { id, status: transfer.status === "approved" ? "approved" : "pending" },
        data: { status: "cancelled", cancelledBy: actor.userId, cancelledAt: new Date(), cancelReason: reason },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_TRANSFER_DONE", `${transfer.transferNo} is ${transfer.status} and can no longer be cancelled`);
      // Its requisition is approved again, waiting for another transfer.
      if (transfer.requisition) {
        await tx.lubBayRequisition.updateMany({ where: { id: transfer.requisition.id, status: "transferred" }, data: { status: "approved" } });
      }
      if (transfer.status !== "approved") return;
      for (const line of transfer.lines) {
        for (const pick of line.picks) {
          await tx.lubBayBatch.update({ where: { id: pick.batch.id }, data: { onHand: { increment: pick.quantity } } });
          await tx.lubBayStockMove.create({
            data: { level: "central", itemId: line.item.id, batchId: pick.batch.id, kind: "transferReturn", quantity: pick.quantity, transferId: id, createdBy: actor.userId },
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
