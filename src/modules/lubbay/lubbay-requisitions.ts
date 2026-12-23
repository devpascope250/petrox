import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { siteSells } from "../sites/site-items.js";
import { emailApprovers, notify, usersWithPermission } from "../notices/notices.js";
import { assertApprover, assignedTo, D, itemRef, presentItem, resolveLines, unitRef, userName, type Db } from "./lubbay-shared.js";
import type { ListQuery, RequisitionApprove, RequisitionBody } from "./lubbay.schema.js";

const requisitionSelect = {
  id: true, requisitionNo: true, reason: true, status: true, createdAt: true, decidedAt: true, decisionComment: true,
  cancelledAt: true, cancelReason: true,
  site: { select: { id: true, name: true } },
  creator: userName, decider: userName, canceller: userName,
  lines: {
    orderBy: { id: "asc" },
    select: { id: true, quantity: true, factor: true, approvedQuantity: true, changeReason: true, item: itemRef, itemUnit: unitRef },
  },
  transfers: { orderBy: { createdAt: "asc" }, select: { id: true, transferNo: true, status: true, createdAt: true } },
} satisfies Prisma.LubBayRequisitionSelect;

function present({ lines, ...row }: Prisma.LubBayRequisitionGetPayload<{ select: typeof requisitionSelect }>) {
  return {
    ...row,
    lines: lines.map(({ item, quantity, approvedQuantity, ...line }) => ({
      ...line, item: presentItem(item), quantity: Number(quantity),
      approvedQuantity: approvedQuantity === null ? null : Number(approvedQuantity),
    })),
  };
}

const link = (id: string) => `/lubbay/requisitions?open=${id}`;
const NOTICE = "lubbay.requisition";

/**
 * LubBay requisitions (rule of 2026-12-10): a site asks central for stock.
 *
 *   pending      raised by someone at the site, only for packs central holds and the site
 *                sells, each at most what central holds. Central's approvers get a notice.
 *   approved     a LUBBAY_REQUISITION approver approved it, changing a quantity only with a
 *                reason (0 drops a line). The site and whoever raises transfers get a notice.
 *   rejected     with a reason; the site gets a notice.
 *   transferred  its one transfer was made, carrying exactly the approved quantities. If that
 *                transfer is cancelled, the requisition is approved again.
 *
 * Nothing is held for it: central's stock is checked again when the transfer is made and approved.
 */
/** Litres (pieces) to 2 decimals, for messages. */
const round2 = (n: number) => Math.round(n * 100) / 100;

export class LubBayRequisitions {
  constructor(private db: PrismaClient) {}

  async list(query: ListQuery, actor: AuthUser) {
    const siteId = isSiteBound(actor) ? (actor.siteId ?? "none") : query.siteId;
    const where: Prisma.LubBayRequisitionWhereInput = {
      createdAt: { gte: query.startDate, lte: query.endDate },
      ...(siteId ? { siteId } : {}),
      ...(query.status ? { status: query.status as never } : {}),
      ...(query.search ? {
        OR: [
          { requisitionNo: { contains: query.search } },
          { site: { name: { contains: query.search } } },
          { lines: { some: { item: { name: { contains: query.search } } } } },
        ],
      } : {}),
    };
    const [rows, total, waiting] = await this.db.$transaction([
      this.db.lubBayRequisition.findMany({ ...paginationArgs(query), where, select: requisitionSelect, orderBy: sortedBy("LubBayRequisition", query, [{ createdAt: "desc" }])}),
      this.db.lubBayRequisition.count({ where }),
      // The tabs' counts, whatever the dates: what waits for review and for a transfer.
      this.db.lubBayRequisition.groupBy({ by: ["status"], where: { ...(siteId ? { siteId } : {}), status: { in: ["pending", "approved"] } }, _count: { _all: true }, orderBy: { status: "asc" } }),
    ]);
    const count = (status: string) => (waiting as Array<{ status: string; _count: { _all: number } }>).find((row) => row.status === status)?._count._all ?? 0;
    return { ...paginatedData(rows.map(present), total, query), waiting: { review: count("pending"), transfer: count("approved") } };
  }

  async find(id: string, actor?: AuthUser, db: Db = this.db) {
    const row = await db.lubBayRequisition.findUnique({ where: { id }, select: requisitionSelect });
    if (!row || (actor && isSiteBound(actor) && actor.siteId !== row.site.id)) throw new NotFoundError("Requisition");
    return present(row);
  }

  /** What a site may ask for: packs central holds now, of products the site sells. */
  async options(siteId: string, actor: AuthUser) {
    if (isSiteBound(actor) && actor.siteId !== siteId && !(await assignedTo(this.db, actor, siteId))) throw forbidden("Not your site");
    const [items, held] = await Promise.all([
      this.db.item.findMany({
        where: { status: "active", parentId: { not: null }, items: { none: {} }, cuves: { none: {} } },
        select: { ...itemRef.select, itemUnits: { where: { status: "active" }, orderBy: { factorialValue: "asc" }, select: unitRef.select } },
        orderBy: { name: "asc" },
      }),
      this.db.lubBayBatch.groupBy({ by: ["itemUnitId"], where: { onHand: { gt: 0 } }, _sum: { onHand: true } }),
    ]);
    const onHand = new Map(held.map((row) => [row.itemUnitId, Number(row._sum.onHand ?? 0)]));
    const rows = [];
    for (const { itemUnits, ...item } of items) {
      const units = itemUnits
        .map((unit) => ({ ...unit, centralOnHand: Math.round((onHand.get(unit.id) ?? 0) * 100) / 100 })) // in litres (pieces)
        .filter((unit) => unit.centralOnHand > 0);
      if (units.length && (await siteSells(this.db, siteId, item.id))) rows.push({ ...presentItem(item), units });
    }
    return { siteId, items: rows };
  }

  private async checked(db: Db, body: RequisitionBody, actor: AuthUser) {
    const site = await db.tblSite.findUnique({ where: { id: body.siteId }, select: { name: true, status: true } });
    if (!site) throw new NotFoundError("Site");
    if (site.status !== "active") throw new BusinessError("LUBBAY_SITE_INACTIVE", `${site.name} is switched off`);
    if (!(await assignedTo(db, actor, body.siteId))) throw forbidden(`Only someone assigned to ${site.name} can ask for its stock`);
    const lines = await resolveLines(db, body.lines);
    const seen = new Set<string>();
    const wanted = new Map<string, Prisma.Decimal>();
    for (const line of lines) {
      if (seen.has(line.itemUnitId)) throw new BusinessError("LUBBAY_REQUISITION_LINE", `${line.name} (${line.unitCode}) is listed twice`);
      seen.add(line.itemUnitId);
      if (!(await siteSells(db, body.siteId, line.itemId))) {
        throw new BusinessError("LUBBAY_SITE_DOES_NOT_SELL", `${site.name} does not sell ${line.name}`);
      }
      wanted.set(line.itemUnitId, line.baseQuantity);
    }
    // Only what central holds can be asked for — per pack, as held.
    const held = await db.lubBayBatch.groupBy({ by: ["itemUnitId"], where: { itemUnitId: { in: [...wanted.keys()] }, onHand: { gt: 0 } }, _sum: { onHand: true } });
    for (const line of lines) {
      const have = D(held.find((row) => row.itemUnitId === line.itemUnitId)?._sum.onHand ?? 0);
      if (have.lessThan(line.baseQuantity)) {
        throw new BusinessError("LUBBAY_SHORT",
          `Central holds ${have.toDecimalPlaces(2).toString()} ${line.baseCode} of ${line.name} (${line.unitCode}); ${line.baseQuantity.toString()} ${line.baseCode} was asked`);
      }
    }
    return { site, lines: lines.map((line) => ({ itemId: line.itemId, itemUnitId: line.itemUnitId, quantity: line.quantity, factor: line.factor })) };
  }

  async create(body: RequisitionBody, actor: AuthUser) {
    const { id, notice } = await this.db.$transaction(async (tx) => {
      const { site, lines } = await this.checked(tx, body, actor);
      const requisitionNo = await nextDocumentNumber(tx, { name: "lubbay-requisition", period: currentPeriod(), prefix: "LRQ" });
      const row = await tx.lubBayRequisition.create({
        data: { requisitionNo, siteId: body.siteId, reason: body.reason ?? null, createdBy: actor.userId, lines: { create: lines } },
        select: { id: true },
      });
      const approvers = await tx.moduleApprover.findMany({ where: { type: "LUBBAY_REQUISITION", status: "active" }, select: { userId: true } });
      const notice = {
        title: `${requisitionNo}: ${site.name} asks for stock`,
        description: `${lines.length} item${lines.length === 1 ? "" : "s"} to review${body.reason ? ` — ${body.reason}` : ""}.`,
        link: link(row.id), createdBy: actor.userId,
      };
      await notify(tx, { ...notice, type: NOTICE, userIds: approvers.map((a) => a.userId) });
      return { id: row.id, notice };
    });
    // Only once it is saved: approvers who asked for emails get it by email too.
    await emailApprovers(this.db, "LUBBAY_REQUISITION", { ...notice, actionLabel: "Review the requisition" });
    return this.find(id);
  }

  async update(id: string, body: RequisitionBody, actor: AuthUser) {
    const current = await this.find(id, actor);
    if (current.status !== "pending") throw new BusinessError("LUBBAY_REQUISITION_LOCKED", `${current.requisitionNo} is ${current.status} and can no longer change`);
    if (body.siteId !== current.site.id) throw new BusinessError("LUBBAY_REQUISITION_LOCKED", "A requisition stays with its site");
    await this.db.$transaction(async (tx) => {
      const { lines } = await this.checked(tx, body, actor);
      const claimed = await tx.lubBayRequisition.updateMany({ where: { id, status: "pending" }, data: { reason: body.reason ?? null } });
      if (!claimed.count) throw new BusinessError("LUBBAY_REQUISITION_LOCKED", `${current.requisitionNo} was decided meanwhile`);
      await tx.lubBayRequisitionLine.deleteMany({ where: { requisitionId: id } });
      await tx.lubBayRequisitionLine.createMany({ data: lines.map((line) => ({ ...line, requisitionId: id })) });
    });
    return this.find(id);
  }

  /** A LUBBAY_REQUISITION approver: every line decided, a changed quantity with its reason. */
  async approve(id: string, body: RequisitionApprove, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_REQUISITION");
    await this.db.$transaction(async (tx) => {
      const current = await this.find(id, undefined, tx);
      if (current.status !== "pending") throw new BusinessError("LUBBAY_REQUISITION_NOT_PENDING", "Only a pending requisition can be approved");
      let any = false;
      for (const line of current.lines) {
        const typed = body.lines.find((row) => row.lineId === line.id);
        if (!typed) throw new BusinessError("LUBBAY_REQUISITION_INCOMPLETE", `Decide ${line.item.name} (${line.itemUnit.unit.code})`);
        const changed = typed.approvedQuantity !== line.quantity;
        if (changed && !typed.changeReason) {
          throw new BusinessError("LUBBAY_REQUISITION_REASON", `${line.item.name}: ${round2(Number(line.quantity) * line.factor)} ${line.item.baseUnit?.code ?? "L"} was asked; say why ${round2(typed.approvedQuantity * line.factor)} is approved`);
        }
        if (typed.approvedQuantity > 0) any = true;
        await tx.lubBayRequisitionLine.update({
          where: { id: line.id }, data: { approvedQuantity: D(typed.approvedQuantity), changeReason: changed ? typed.changeReason : null },
        });
      }
      if (!any) throw new BusinessError("LUBBAY_REQUISITION_EMPTY", "Nothing is approved: reject it instead, saying why");
      const claimed = await tx.lubBayRequisition.updateMany({
        where: { id, status: "pending" }, data: { status: "approved", decidedBy: userId, decidedAt: new Date(), decisionComment: body.comment ?? null },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_REQUISITION_NOT_PENDING", "It was decided meanwhile");
      const changed = body.lines.filter((row) => row.changeReason).length;
      await notify(tx, {
        type: NOTICE, title: `${current.requisitionNo} approved`,
        description: `For ${current.site.name}${changed ? `, ${changed} quantit${changed === 1 ? "y" : "ies"} changed` : ""}. Ready to transfer.`,
        link: link(id), createdBy: userId,
        // The site that asked, and whoever raises transfers at central.
        userIds: [current.creator.id, ...(await usersWithPermission(tx, ["lubbay.transfers.create", "lubbay.transfers.manage"]))],
      });
    });
    return this.find(id);
  }

  async reject(id: string, reason: string, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_REQUISITION");
    await this.db.$transaction(async (tx) => {
      const current = await this.find(id, undefined, tx);
      const claimed = await tx.lubBayRequisition.updateMany({
        where: { id, status: "pending" }, data: { status: "rejected", decidedBy: userId, decidedAt: new Date(), decisionComment: reason },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_REQUISITION_NOT_PENDING", "Only a pending requisition can be rejected");
      await notify(tx, {
        type: NOTICE, title: `${current.requisitionNo} rejected`, description: reason, link: link(id), createdBy: userId, userIds: [current.creator.id],
      });
    });
    return this.find(id);
  }

  /** The site withdraws it while it waits for review. */
  async cancel(id: string, reason: string, actor: AuthUser) {
    const current = await this.find(id, actor);
    if (isSiteBound(actor) && !(await assignedTo(this.db, actor, current.site.id))) throw forbidden(`Only someone assigned to ${current.site.name} can cancel it`);
    const claimed = await this.db.lubBayRequisition.updateMany({
      where: { id, status: "pending" }, data: { status: "cancelled", cancelledBy: actor.userId, cancelledAt: new Date(), cancelReason: reason },
    });
    if (!claimed.count) throw new BusinessError("LUBBAY_REQUISITION_NOT_PENDING", `${current.requisitionNo} is ${current.status}: only a pending one can be cancelled`);
    return this.find(id);
  }

  /** Approved requisitions still to transfer, for the transfer form's "From requisition". */
  async toTransfer(siteId?: string) {
    const rows = await this.db.lubBayRequisition.findMany({
      where: { status: "approved", ...(siteId ? { siteId } : {}) }, select: requisitionSelect, orderBy: { decidedAt: "asc" },
    });
    return rows.map(present);
  }
}

/**
 * The transfer's lines when made from a requisition: exactly what was approved,
 * and the requisition claimed so it makes one transfer only. Called inside the
 * transfer's own transaction.
 */
export async function claimForTransfer(tx: Prisma.TransactionClient, requisitionId: string, siteId: string) {
  const row = await tx.lubBayRequisition.findUnique({
    where: { id: requisitionId },
    select: { requisitionNo: true, status: true, siteId: true, lines: { select: { itemId: true, itemUnitId: true, approvedQuantity: true, factor: true } } },
  });
  if (!row) throw new NotFoundError("Requisition");
  if (row.siteId !== siteId) throw new BusinessError("LUBBAY_REQUISITION_SITE", `${row.requisitionNo} is for another site`);
  const claimed = await tx.lubBayRequisition.updateMany({ where: { id: requisitionId, status: "approved" }, data: { status: "transferred" } });
  if (!claimed.count) throw new BusinessError("LUBBAY_REQUISITION_NOT_APPROVED", `${row.requisitionNo} is ${row.status}: only an approved requisition not yet transferred can be`);
  return row.lines
    .filter((line) => line.approvedQuantity && D(line.approvedQuantity).greaterThan(0))
    .map((line) => ({ itemId: line.itemId, itemUnitId: line.itemUnitId, quantity: Number(line.approvedQuantity) }));
}
