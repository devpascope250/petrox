import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { assertApprover, assignedTo, D, day, tellApprovers, itemRef, presentItem, unitRef, userName, type Db } from "./lubbay-shared.js";
import { tradedUnder } from "../items/items-catalogue.js";
import { heldAt, levelOf, putOn, takeUnit, type Place } from "./lubbay-place-stock.js";
import { orderPricesOf } from "./lubbay-order-prices.js";
import { dayStatusOf } from "./lubbay-days.js";
import type { CountBody, CountListQuery, CountSheetQuery } from "./lubbay.schema.js";
import { notify } from "../notices/notices.js";

const link = (id: string) => `/lubbay/stock-evaluation?open=${id}`;

/** Where a count was made, as a notice names it. */
async function placeName(db: Db, siteId: string | null) {
  if (!siteId) return "central";
  return (await db.tblSite.findUnique({ where: { id: siteId }, select: { name: true } }))?.name ?? "a site";
}

/** The approvers are told a count waits for them. */
async function askApproval(db: Db, count: { id: string; countNo: string; siteId: string | null }, again: boolean, userId: string) {
  await tellApprovers(db, "LUBBAY_COUNT", {
    title: `${count.countNo} waits for approval`,
    description: `Stock evaluation at ${await placeName(db, count.siteId)}${again ? ", corrected" : ""}: approve it to adjust stock.`,
    link: link(count.id), createdBy: userId,
  });
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Today in Rwanda (UTC+2), as the calendar day a count is dated. */
export const kigaliToday = (now = Date.now()) => new Date(`${new Date(now + 2 * 3600_000).toISOString().slice(0, 10)}T00:00:00Z`);
const isToday = (date: Date) => date.getTime() === kigaliToday().getTime();

const countSelect = {
  id: true, countNo: true, level: true, countDate: true, note: true, status: true,
  approvedAt: true, cancelledAt: true, cancelReason: true, createdAt: true,
  site: { select: { id: true, name: true } },
  creator: userName, approver: userName, canceller: userName,
  _count: { select: { moves: true } },
  lines: {
    orderBy: { id: "asc" },
    select: { id: true, theory: true, physical: true, ebm: true, comment: true, item: itemRef, itemUnit: unitRef },
  },
} satisfies Prisma.LubBayCountSelect;

/**
 * The cost per base unit a difference is valued at, and a found surplus is
 * booked at: the pack's Order Pricing P.Price divided by its factor, else the
 * newest batch of that pack (already per base unit). Order Pricing first: old
 * batches carried a placeholder cost (200) that must not spread.
 */
async function unitCosts(db: Db, itemUnitIds: string[]) {
  const ids = [...new Set(itemUnitIds)];
  const [batches, prices, units] = await Promise.all([
    db.lubBayBatch.findMany({ where: { itemUnitId: { in: ids }, unitCost: { not: null } }, orderBy: { createdAt: "desc" }, select: { itemUnitId: true, unitCost: true } }),
    orderPricesOf(db, ids),
    db.itemUnit.findMany({ where: { id: { in: ids } }, select: { id: true, factorialValue: true } }),
  ]);
  // Since 2026-12-23 quantities and prices are recorded as typed (litres, pieces, kg); the pack (12X1L) is only a label: no factor.
  const factor = new Map(units.map((unit) => [unit.id, 1]));
  const costs = new Map<string, Prisma.Decimal>();
  for (const batch of [...batches].reverse()) costs.set(batch.itemUnitId, batch.unitCost!);
  for (const [id, price] of prices) costs.set(id, price.div(factor.get(id) ?? 1).toDecimalPlaces(4));
  return costs;
}

/**
 * Stock Evaluation, as the old system called it: a stock count at central or
 * at one LubBay site. The sheet lists every pack the place holds or has held,
 * with what the books say (theory); the counter types what is really there
 * (physical), what the EBM shows, and a comment — all in the item's base
 * measure (litres, pieces), as stock is held: 2 full 3X4L cartons and one
 * 4 L can are 28 on 3X4L. Saving freezes the theory as
 * it was then; approving — an approver's act — adjusts stock by the
 * difference: a short is taken off, soonest expiry first; a surplus is added
 * to the newest batch of that unit, or a new "count" batch when there is none.
 * Sales and transfers after the count keep their own effect.
 *
 * A count is made today only (Rwanda time), against the books as they are now,
 * and its sheet changes only while it is still today; after that only the
 * approver approves it, or it is cancelled. "Theory = physical" saves at once
 * a count of everything held, nothing different: approved, as nothing moves.
 *
 * One evaluation a place a day (a cancelled one does not count). A site's
 * day that central returned opens that day's evaluation again: its physical,
 * EBM and comments change, its theory stays as the books stood then. An
 * approved one that moved no stock (theory = physical) can be reopened the
 * same way — it goes back to waiting for approval.
 */
export class LubBayCounts {
  constructor(private db: PrismaClient) {}

  private place(siteId: string | null | undefined, actor: AuthUser): Place {
    if (isSiteBound(actor)) {
      if (!actor.siteId) throw new NotFoundError("Your site");
      if (siteId && siteId !== actor.siteId) throw forbidden("You can count your own site only");
      return { siteId: actor.siteId };
    }
    return { siteId: siteId ?? null };
  }

  /** Whether the sheet may change now: its own day, or later while that day is returned at the site. */
  private async openDay(siteId: string | null | undefined, countDate: string) {
    if (countDate === day(kigaliToday())) return true;
    return Boolean(siteId) && (await dayStatusOf(this.db, siteId!, new Date(`${countDate}T00:00:00Z`))) === "returned";
  }

  private async present(row: Prisma.LubBayCountGetPayload<{ select: typeof countSelect }>) {
    const costs = await unitCosts(this.db, row.lines.map((line) => line.itemUnit.id));
    let value = 0;
    const lines = row.lines.map(({ item, theory, physical, ebm, ...line }) => {
      const difference = round(Number(physical) - Number(theory));
      const cost = costs.get(line.itemUnit.id);
      const differenceValue = cost === undefined ? null : round(difference * Number(cost));
      value += differenceValue ?? 0;
      return {
        ...line, item: presentItem(item), theory: Number(theory), physical: Number(physical),
        ebm: ebm === null ? null : Number(ebm), difference, unitCost: cost === undefined ? null : Number(cost), differenceValue,
      };
    });
    const { _count, ...rest } = row;
    // Waiting, or approved without moving stock, and on a day still open for it.
    const reopenable = row.status === "draft" || (row.status === "approved" && _count.moves === 0);
    return {
      ...rest, countDate: day(row.countDate), lines,
      editable: reopenable && (await this.openDay(row.site?.id, day(row.countDate)!)),
      totals: {
        lines: lines.length,
        short: lines.filter((l) => l.difference < 0).length,
        over: lines.filter((l) => l.difference > 0).length,
        value: round(value),
      },
    };
  }

  async list(query: CountListQuery, actor: AuthUser) {
    const siteFilter = isSiteBound(actor) ? { siteId: actor.siteId ?? "none" } : query.siteId === "central" ? { level: "central" as const } : query.siteId ? { siteId: query.siteId } : {};
    const where: Prisma.LubBayCountWhereInput = {
      countDate: { gte: query.startDate, lte: query.endDate },
      ...siteFilter,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search ? { OR: [{ countNo: { contains: query.search } }, { site: { name: { contains: query.search } } }] } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.lubBayCount.findMany({ ...paginationArgs(query), where, select: countSelect, orderBy: sortedBy("LubBayCount", query, [{ countDate: "desc" }, { createdAt: "desc" }])}),
      this.db.lubBayCount.count({ where }),
    ]);
    return paginatedData(await Promise.all(rows.map((row) => this.present(row))), total, query);
  }

  async find(id: string, actor?: AuthUser) {
    const row = await this.db.lubBayCount.findUnique({ where: { id }, select: countSelect });
    if (!row || (actor && isSiteBound(actor) && row.site?.id !== actor.siteId)) throw new NotFoundError("Stock evaluation");
    return this.present(row);
  }

  /** What the books hold now of each unit at the place — the sheet a count is typed on. */
  async sheet(query: CountSheetQuery, actor: AuthUser) {
    const place = this.place(query.siteId, actor);
    const held = await heldAt(this.db, place, {}, { includeEmpty: true });
    const totals = new Map<string, Prisma.Decimal>();
    for (const row of held) totals.set(row.itemUnitId, (totals.get(row.itemUnitId) ?? D(0)).add(row.quantity));
    const narrowed = query.classId || query.itemId;
    const units = await this.db.itemUnit.findMany({
      where: { id: { in: [...totals.keys()] }, ...(narrowed ? { item: tradedUnder(query) } : {}) },
      select: { ...unitRef.select, item: itemRef },
    });
    const site = place.siteId ? await this.db.tblSite.findUnique({ where: { id: place.siteId }, select: { id: true, name: true } }) : null;
    return {
      site,
      rows: units
        .map(({ item, ...unit }) => ({ itemUnit: unit, item: presentItem(item), theory: round(Number(totals.get(unit.id) ?? 0)) }))
        .sort((a, b) => a.item.path.join(" › ").localeCompare(b.item.path.join(" › ")) || a.itemUnit.unit.code.localeCompare(b.itemUnit.unit.code)),
    };
  }

  /** The counted lines, each with the theory as it is now. */
  private async lines(place: Place, body: CountBody) {
    const ids = body.lines.map((line) => line.itemUnitId);
    if (new Set(ids).size !== ids.length) throw new BusinessError("LUBBAY_COUNT_TWICE", "A unit is counted twice — keep one line per unit");
    const units = await this.db.itemUnit.findMany({ where: { id: { in: ids } }, select: { id: true, itemId: true } });
    const held = await heldAt(this.db, place, { itemUnitIds: ids });
    const theory = new Map<string, Prisma.Decimal>();
    for (const row of held) theory.set(row.itemUnitId, (theory.get(row.itemUnitId) ?? D(0)).add(row.quantity));
    return body.lines.map((line) => {
      const unit = units.find((row) => row.id === line.itemUnitId);
      if (!unit) throw new NotFoundError("Item unit");
      return {
        itemId: unit.itemId, itemUnitId: unit.id, theory: theory.get(unit.id) ?? D(0), physical: D(line.physical),
        ebm: line.ebm === null || line.ebm === undefined ? null : D(line.ebm), comment: line.comment ?? null,
      };
    });
  }

  private async assertPlace(place: Place, actor: AuthUser) {
    if (place.siteId) {
      const site = await this.db.tblSite.findUnique({ where: { id: place.siteId }, select: { status: true, name: true } });
      if (!site) throw new NotFoundError("Site");
      if (isSiteBound(actor) && !(await assignedTo(this.db, actor, place.siteId))) throw forbidden(`You are not assigned to ${site.name}`);
    }
  }

  private assertToday(date: Date) {
    if (!isToday(date)) throw new BusinessError("LUBBAY_COUNT_NOT_TODAY", `A stock evaluation is made on today's date only (${day(kigaliToday())})`);
  }

  /** One open count per place: two at once would each adjust the same stock. */
  private async assertNoneOpen(place: Place) {
    const open = await this.db.lubBayCount.findFirst({ where: { ...levelOf(place), status: "draft" }, select: { countNo: true } });
    if (open) throw new BusinessError("LUBBAY_COUNT_OPEN", `${open.countNo} is still waiting for approval here — finish or cancel it first`);
  }

  /** One evaluation a place a day: a second one is an edit of the first. */
  private async assertNoneToday(place: Place) {
    const done = await this.db.lubBayCount.findFirst({ where: { ...levelOf(place), countDate: kigaliToday(), status: { not: "cancelled" } }, select: { countNo: true } });
    if (done) throw new BusinessError("LUBBAY_COUNT_DONE_TODAY", `${done.countNo} already evaluates today's stock here — one evaluation a day: open it to change it`);
  }

  async create(body: CountBody, actor: AuthUser) {
    this.assertToday(body.countDate);
    const place = this.place(body.siteId, actor);
    await this.assertPlace(place, actor);
    await this.assertNoneOpen(place);
    await this.assertNoneToday(place);
    const lines = await this.lines(place, body);
    const id = await this.db.$transaction(async (tx) => {
      const countNo = await nextDocumentNumber(tx, { name: "lubbay-count", period: currentPeriod(), prefix: "SE" });
      const row = await tx.lubBayCount.create({
        data: { countNo, ...levelOf(place), countDate: body.countDate, note: body.note ?? null, createdBy: actor.userId, lines: { create: lines } },
        select: { id: true, countNo: true, siteId: true },
      });
      await askApproval(tx, row, false, actor.userId);
      return row.id;
    });
    return this.find(id);
  }

  async update(id: string, body: CountBody, actor: AuthUser) {
    const current = await this.find(id, actor);
    const reopening = current.status === "approved";
    if (!current.editable) {
      if (current.status === "draft" || (reopening && !current.lines.some((line) => line.difference !== 0))) {
        throw new BusinessError("LUBBAY_COUNT_PAST", `${current.countNo} was made on ${current.countDate} and can no longer change — unless central returns that day to the site`);
      }
      throw new BusinessError("LUBBAY_COUNT_LOCKED", `${current.countNo} is ${current.status}${reopening ? " and moved stock" : ""}: it can no longer change`);
    }
    if (day(body.countDate) !== current.countDate) throw new BusinessError("LUBBAY_COUNT_DATE", `${current.countNo} stays on ${current.countDate}`);
    const place = { siteId: current.site?.id ?? null };
    let lines = await this.lines(place, body);
    if (current.countDate !== day(kigaliToday())) {
      // A returned day: the theory stays as the books stood that day, on the products counted then.
      const saved = new Map(current.lines.map((line) => [line.itemUnit.id, line.theory]));
      lines = lines.map((line) => {
        if (!saved.has(line.itemUnitId)) throw new BusinessError("LUBBAY_COUNT_PAST_LINE", `Only the products counted on ${current.countDate} can be corrected`);
        return { ...line, theory: D(saved.get(line.itemUnitId)!) };
      });
    }
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayCount.updateMany({
        where: { id, status: current.status, ...(reopening ? { moves: { none: {} } } : {}) },
        // Reopened: it waits for approval again, and approval moves the difference then.
        data: { note: body.note ?? null, ...(reopening ? { status: "draft" as const, approvedBy: null, approvedAt: null } : {}) },
      });
      if (!claimed.count) throw new BusinessError("LUBBAY_COUNT_LOCKED", `${current.countNo} changed a moment ago: reload it`);
      await tx.lubBayCountLine.deleteMany({ where: { countId: id } });
      await tx.lubBayCountLine.createMany({ data: lines.map((line) => ({ ...line, countId: id })) });
      if (reopening) await askApproval(tx, { id, countNo: current.countNo, siteId: current.site?.id ?? null }, true, actor.userId);
    });
    return this.find(id);
  }

  /**
   * Theory = physical: today's count of everything the place holds, every line
   * as the books say. Nothing differs, so nothing moves: saved approved.
   */
  async matches(body: { siteId?: string | null; note?: string | null }, actor: AuthUser) {
    const place = this.place(body.siteId, actor);
    await this.assertPlace(place, actor);
    await this.assertNoneOpen(place);
    await this.assertNoneToday(place);
    const held = await heldAt(this.db, place, {});
    const totals = new Map<string, Prisma.Decimal>();
    for (const row of held) totals.set(row.itemUnitId, (totals.get(row.itemUnitId) ?? D(0)).add(row.quantity));
    if (!totals.size) throw new BusinessError("LUBBAY_COUNT_EMPTY", "Nothing is held here to evaluate");
    const units = await this.db.itemUnit.findMany({ where: { id: { in: [...totals.keys()] } }, select: { id: true, itemId: true } });
    const id = await this.db.$transaction(async (tx) => {
      const countNo = await nextDocumentNumber(tx, { name: "lubbay-count", period: currentPeriod(), prefix: "SE" });
      const now = new Date();
      const row = await tx.lubBayCount.create({
        data: {
          countNo, ...levelOf(place), countDate: kigaliToday(), note: body.note ?? "Theory = physical", createdBy: actor.userId,
          status: "approved", approvedBy: actor.userId, approvedAt: now,
          lines: { create: units.map((unit) => ({ itemId: unit.itemId, itemUnitId: unit.id, theory: totals.get(unit.id)!, physical: totals.get(unit.id)! })) },
        },
        select: { id: true },
      });
      return row.id;
    });
    return this.find(id);
  }

  /** Adjusts stock by each line's difference. */
  async approve(id: string, userId: string) {
    await assertApprover(this.db, userId, "LUBBAY_COUNT");
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayCount.updateMany({ where: { id, status: "draft" }, data: { status: "approved", approvedBy: userId, approvedAt: new Date() } });
      if (!claimed.count) throw new BusinessError("LUBBAY_COUNT_NOT_DRAFT", "Only a count waiting for approval can be approved");
      const count = await tx.lubBayCount.findUniqueOrThrow({ where: { id }, select: { countNo: true, siteId: true, createdBy: true, lines: true } });
      await notify(tx, {
        type: "LUBBAY_COUNT", title: `${count.countNo} approved`, description: `Stock at ${await placeName(tx, count.siteId)} now follows the count.`,
        link: link(id), createdBy: userId, userIds: [count.createdBy],
      });
      const place: Place = { siteId: count.siteId };
      const costs = await unitCosts(tx, count.lines.map((line) => line.itemUnitId));
      for (const line of count.lines) {
        const difference = line.physical.sub(line.theory);
        if (difference.isZero()) continue;
        const move = { ...levelOf(place), itemId: line.itemId, kind: "countAdjust" as const, countId: id, createdBy: userId };
        if (difference.lessThan(0)) {
          // Short: taken off soonest expiry first — whatever is still there.
          const { picks } = await takeUnit(tx, place, line.itemUnitId, difference.negated());
          for (const pick of picks) await tx.lubBayStockMove.create({ data: { ...move, batchId: pick.batchId, quantity: pick.quantity.negated() } });
          continue;
        }
        // Surplus: onto the newest batch of the unit here, or a batch of its own.
        const here = await heldAt(tx, place, { itemUnitIds: [line.itemUnitId] }, { includeEmpty: true });
        const newest = here.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
        let batch = newest ? { id: newest.batchId, itemId: newest.itemId } : null;
        if (!batch) {
          batch = await tx.lubBayBatch.create({
            data: {
              origin: "count", itemId: line.itemId, itemUnitId: line.itemUnitId, reference: count.countNo,
              unitCost: costs.get(line.itemUnitId) ?? null,
              // Found, not bought: nothing was received. The surplus is put on it below.
              received: 0, onHand: 0,
            },
            select: { id: true, itemId: true },
          });
        }
        await putOn(tx, place, batch, difference);
        await tx.lubBayStockMove.create({ data: { ...move, batchId: batch.id, quantity: difference } });
      }
    });
    return this.find(id);
  }

  /** A count not yet approved can be dropped; an approved one has moved stock and stays. */
  async cancel(id: string, reason: string, actor: AuthUser) {
    await this.find(id, actor);
    const claimed = await this.db.lubBayCount.updateMany({
      where: { id, status: "draft" }, data: { status: "cancelled", cancelledBy: actor.userId, cancelledAt: new Date(), cancelReason: reason },
    });
    if (!claimed.count) throw new BusinessError("LUBBAY_COUNT_NOT_DRAFT", "Only a count waiting for approval can be cancelled");
    return this.find(id);
  }
}
