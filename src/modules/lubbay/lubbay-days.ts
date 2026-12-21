import { z } from "zod";
import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { stepApprovers } from "../approvals/approvals.js";
import { notify } from "../notices/notices.js";
import { assertApprover, assignedTo, day, userName } from "./lubbay-shared.js";
import type { LubBaySales } from "./lubbay-sales.js";

const dateSchema = z.coerce.date("Choose the day").transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`));
export const daysQuerySchema = z.object({ date: dateSchema });
export const dayBodySchema = z.object({ siteId: uuidSchema, date: dateSchema });
export const returnBodySchema = dayBodySchema.extend({ comment: z.string().trim().min(1, "Say what the site must correct").max(2000) });
export const forceBodySchema = z.object({ date: dateSchema });

const round = (n: number) => Math.round(n * 100) / 100;
const LINK = "/lubbay/days";

/**
 * Day sign-off (the old "Modification sells report", dash?tab=byapprvsll).
 * A LubBay site publishes its day once its sales are in; central approves it
 * — every sale of the day still waiting is approved with it, taking its stock
 * — or returns it with a comment, and the site is told. "Force publish all
 * sites" publishes every site's day that has sales and is not yet published.
 * While a day is published or approved the site cannot add or change a sale
 * on it (`assertDayOpen`).
 */
export class LubBayDays {
  constructor(private db: PrismaClient, private sales: LubBaySales) {}

  private async siteCheck(siteId: string, actor: AuthUser) {
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } });
    if (!site) throw new NotFoundError("Site");
    if (isSiteBound(actor) && !(await assignedTo(this.db, actor, siteId))) throw forbidden(`You are not assigned to ${site.name}`);
    return site;
  }

  /** Every site with sales that day, or a day row: its takings, what waits, where its day stands, and its history. */
  async list(date: Date, actor: AuthUser) {
    const own = isSiteBound(actor) ? actor.siteId ?? "none" : undefined;
    const [sales, days] = await Promise.all([
      this.db.lubBaySale.groupBy({
        by: ["siteId", "status"], where: { saleDate: date, status: { not: "cancelled" }, ...(own ? { siteId: own } : {}) },
        _sum: { total: true, discount: true }, _count: { _all: true },
      }),
      this.db.lubBayDay.findMany({
        where: { day: date, ...(own ? { siteId: own } : {}) },
        select: {
          siteId: true, status: true, comment: true, publishedAt: true, decidedAt: true, publisher: userName, decider: userName,
          events: { orderBy: { at: "asc" }, select: { action: true, comment: true, at: true, user: userName } },
        },
      }),
    ]);
    const siteIds = [...new Set([...sales.map((s) => s.siteId), ...days.map((d) => d.siteId), ...(own && own !== "none" ? [own] : [])])];
    const sites = await this.db.tblSite.findMany({ where: { id: { in: siteIds } }, select: { id: true, name: true } });
    const rows = sites.map((site) => {
      const mine = sales.filter((s) => s.siteId === site.id);
      const dayRow = days.find((d) => d.siteId === site.id);
      const total = mine.reduce((sum, s) => sum + Number(s._sum.total ?? 0) - Number(s._sum.discount ?? 0), 0);
      return {
        site, date: day(date),
        status: dayRow?.status ?? "open",
        total: round(total),
        sales: mine.reduce((n, s) => n + s._count._all, 0),
        drafts: mine.find((s) => s.status === "draft")?._count._all ?? 0,
        comment: dayRow?.comment ?? null,
        publisher: dayRow?.publisher ?? null, publishedAt: dayRow?.publishedAt ?? null,
        decider: dayRow?.decider ?? null, decidedAt: dayRow?.decidedAt ?? null,
        events: dayRow?.events ?? [],
      };
    }).sort((a, b) => a.site.name.localeCompare(b.site.name));
    return { date: day(date), rows, totals: { total: round(rows.reduce((s, r) => s + r.total, 0)), drafts: rows.reduce((n, r) => n + r.drafts, 0) } };
  }

  /** The site has said its day is complete. */
  async publish(body: z.infer<typeof dayBodySchema>, actor: AuthUser) {
    const site = await this.siteCheck(body.siteId, actor);
    if (body.date.getTime() > Date.now()) throw new BusinessError("LUBBAY_DAY_FUTURE", "That day has not come yet");
    await this.db.$transaction(async (tx) => {
      const current = await tx.lubBayDay.findUnique({ where: { siteId_day: { siteId: site.id, day: body.date } }, select: { id: true, status: true } });
      if (current && current.status !== "returned") throw new BusinessError("LUBBAY_DAY_DONE", `${site.name}'s ${day(body.date)} is already ${current.status}`);
      const data = { status: "published" as const, publishedBy: actor.userId, publishedAt: new Date(), decidedBy: null, decidedAt: null };
      const row = current
        ? await tx.lubBayDay.update({ where: { id: current.id }, data, select: { id: true } })
        : await tx.lubBayDay.create({ data: { siteId: site.id, day: body.date, ...data }, select: { id: true } });
      await tx.lubBayDayEvent.create({ data: { dayId: row.id, action: "published", userId: actor.userId } });
      const approvers = await stepApprovers(tx, "LUBBAY_SALE", 1);
      await notify(tx, {
        type: "lubbay.day.published", title: `${site.name}: ${day(body.date)} published`,
        description: `${site.name} published its sales of ${day(body.date)}${current ? " again, corrected" : ""}: approve or return it.`,
        link: `${LINK}?date=${day(body.date)}`, createdBy: actor.userId, userIds: approvers.map((a) => a.id),
      });
    });
    return this.one(site.id, body.date, actor);
  }

  /** Every site with sales that day whose day is open or returned is published. */
  async forcePublish(date: Date, actor: AuthUser) {
    const withSales = await this.db.lubBaySale.findMany({ where: { saleDate: date, status: { not: "cancelled" } }, distinct: ["siteId"], select: { siteId: true } });
    let published = 0;
    for (const { siteId } of withSales) {
      await this.db.$transaction(async (tx) => {
        const current = await tx.lubBayDay.findUnique({ where: { siteId_day: { siteId, day: date } }, select: { id: true, status: true } });
        if (current && current.status !== "returned") return;
        const data = { status: "published" as const, publishedBy: actor.userId, publishedAt: new Date(), decidedBy: null, decidedAt: null };
        const row = current
          ? await tx.lubBayDay.update({ where: { id: current.id }, data, select: { id: true } })
          : await tx.lubBayDay.create({ data: { siteId, day: date, ...data }, select: { id: true } });
        await tx.lubBayDayEvent.create({ data: { dayId: row.id, action: "forcePublished", userId: actor.userId } });
        published++;
      });
    }
    return { published, ...(await this.list(date, actor)) };
  }

  /**
   * Approves the day: each sale still waiting is approved (taking its stock)
   * one by one. If one cannot be — the site no longer holds the goods — the
   * ones before it stay approved, the day stays published, and what failed is said.
   */
  async approve(body: z.infer<typeof dayBodySchema>, actor: AuthUser) {
    await assertApprover(this.db, actor.userId, "LUBBAY_SALE");
    const site = await this.siteCheck(body.siteId, actor);
    const current = await this.db.lubBayDay.findUnique({ where: { siteId_day: { siteId: site.id, day: body.date } }, select: { id: true, status: true, publishedBy: true } });
    if (current?.status !== "published") throw new BusinessError("LUBBAY_DAY_NOT_PUBLISHED", `${site.name}'s ${day(body.date)} is ${current?.status ?? "not published"}: only a published day is approved`);
    const drafts = await this.db.lubBaySale.findMany({ where: { siteId: site.id, saleDate: body.date, status: "draft" }, select: { id: true, saleNo: true }, orderBy: { createdAt: "asc" } });
    const failed: string[] = [];
    for (const sale of drafts) {
      try { await this.sales.approve(sale.id, actor.userId); } catch (err) { failed.push(`${sale.saleNo}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    if (failed.length) {
      throw new BusinessError("LUBBAY_DAY_SALES_FAILED", `${drafts.length - failed.length} of ${drafts.length} sales approved; not approved: ${failed.join("; ")}`);
    }
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayDay.updateMany({ where: { id: current.id, status: "published" }, data: { status: "approved", decidedBy: actor.userId, decidedAt: new Date() } });
      if (!claimed.count) throw new BusinessError("LUBBAY_DAY_CHANGED", "This day changed a moment ago: reload");
      await tx.lubBayDayEvent.create({ data: { dayId: current.id, action: "approved", userId: actor.userId } });
      await notify(tx, {
        type: "lubbay.day.approved", title: `${site.name}: ${day(body.date)} approved`,
        description: `${drafts.length} sale${drafts.length === 1 ? "" : "s"} approved with the day.`, link: `${LINK}?date=${day(body.date)}`,
        createdBy: actor.userId, userIds: current.publishedBy ? [current.publishedBy] : [],
      });
    });
    return { approvedSales: drafts.length, ...(await this.one(site.id, body.date, actor)) };
  }

  /** Sends the day back to the site with what to correct; its sales stay drafts the site can change. */
  async returnDay(body: z.infer<typeof returnBodySchema>, actor: AuthUser) {
    const site = await this.siteCheck(body.siteId, actor);
    const current = await this.db.lubBayDay.findUnique({ where: { siteId_day: { siteId: site.id, day: body.date } }, select: { id: true, status: true, publishedBy: true } });
    if (current?.status !== "published") throw new BusinessError("LUBBAY_DAY_NOT_PUBLISHED", `${site.name}'s ${day(body.date)} is ${current?.status ?? "not published"}: only a published day is returned`);
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.lubBayDay.updateMany({ where: { id: current.id, status: "published" }, data: { status: "returned", comment: body.comment, decidedBy: actor.userId, decidedAt: new Date() } });
      if (!claimed.count) throw new BusinessError("LUBBAY_DAY_CHANGED", "This day changed a moment ago: reload");
      await tx.lubBayDayEvent.create({ data: { dayId: current.id, action: "returned", comment: body.comment, userId: actor.userId } });
      // The site: who published it and who wrote the day's sales.
      const writers = await tx.lubBaySale.findMany({ where: { siteId: site.id, saleDate: body.date }, distinct: ["createdBy"], select: { createdBy: true } });
      await notify(tx, {
        type: "lubbay.day.returned", title: `${site.name}: ${day(body.date)} returned`,
        description: `Correct and publish again: ${body.comment}`, link: `${LINK}?date=${day(body.date)}`, createdBy: actor.userId,
        userIds: [...(current.publishedBy ? [current.publishedBy] : []), ...writers.map((w) => w.createdBy)],
      });
    });
    return this.one(site.id, body.date, actor);
  }

  private async one(siteId: string, date: Date, actor: AuthUser) {
    const list = await this.list(date, actor);
    return list.rows.find((r) => r.site.id === siteId) ?? null;
  }
}

/** A sale cannot be added or changed on a day the site has published or central has approved. */
export async function assertDayOpen(db: PrismaClient, siteId: string, saleDate: Date) {
  const row = await db.lubBayDay.findUnique({ where: { siteId_day: { siteId, day: saleDate } }, select: { status: true } });
  if (row && row.status !== "returned") {
    throw new BusinessError("LUBBAY_DAY_SIGNED", `${day(saleDate)} is ${row.status} at this site: ${row.status === "published" ? "ask central to return it" : "it can no longer change"}`);
  }
}

/**
 * The first day that publishes itself: the rule started on 17 Dec 2026, and the
 * hundreds of migrated days before it that were never published stay as they were.
 */
export const AUTO_PUBLISH_FROM = "2026-12-17";
const KIGALI_MS = 2 * 60 * 60_000;
const kigaliDay = (at: Date) => new Date(at.getTime() + KIGALI_MS).toISOString().slice(0, 10);

/**
 * A bay day publishes itself once it is over (Rwanda time): a day with sales
 * or a stock evaluation the site had not published, and a day central returned
 * that the site had not published again by the day after the return. Nobody
 * acted, so the event has no user. Returns the days published.
 */
export async function autoPublishDays(db: PrismaClient, now = new Date()) {
  const today = kigaliDay(now);
  const from = new Date(`${AUTO_PUBLISH_FROM}T00:00:00Z`);
  const before = new Date(`${today}T00:00:00Z`);
  const [sales, counts, returned] = await Promise.all([
    db.lubBaySale.findMany({ where: { status: { not: "cancelled" }, saleDate: { gte: from, lt: before } }, distinct: ["siteId", "saleDate"], select: { siteId: true, saleDate: true } }),
    db.lubBayCount.findMany({ where: { siteId: { not: null }, status: { not: "cancelled" }, countDate: { gte: from, lt: before } }, distinct: ["siteId", "countDate"], select: { siteId: true, countDate: true } }),
    db.lubBayDay.findMany({ where: { status: "returned", day: { gte: from } }, select: { id: true, decidedAt: true } }),
  ]);
  const wanted = new Map<string, { siteId: string; day: Date }>();
  for (const row of sales) wanted.set(`${row.siteId}|${row.saleDate.toISOString()}`, { siteId: row.siteId, day: row.saleDate });
  for (const row of counts) wanted.set(`${row.siteId}|${row.countDate.toISOString()}`, { siteId: row.siteId!, day: row.countDate });
  const existing = wanted.size
    ? await db.lubBayDay.findMany({ where: { OR: [...wanted.values()].map((w) => ({ siteId: w.siteId, day: w.day })) }, select: { siteId: true, day: true } })
    : [];
  for (const row of existing) wanted.delete(`${row.siteId}|${row.day.toISOString()}`);
  let published = 0;
  for (const { siteId, day: date } of wanted.values()) {
    await db.$transaction(async (tx) => {
      const row = await tx.lubBayDay.create({ data: { siteId, day: date, status: "published", publishedAt: now }, select: { id: true } });
      await tx.lubBayDayEvent.create({ data: { dayId: row.id, action: "autoPublished", comment: "Not published by the end of the day", at: now } });
    }).then(() => published++, () => undefined); // published by someone a moment ago: left as it is
  }
  // A return gives the site the rest of that day to correct it.
  for (const row of returned) {
    if (!row.decidedAt || kigaliDay(row.decidedAt) >= today) continue;
    const claimed = await db.lubBayDay.updateMany({ where: { id: row.id, status: "returned" }, data: { status: "published", publishedAt: now, publishedBy: null } });
    if (claimed.count) {
      await db.lubBayDayEvent.create({ data: { dayId: row.id, action: "autoPublished", comment: "Not published again by the day after it was returned", at: now } });
      published++;
    }
  }
  return published;
}

/** Runs `autoPublishDays` at boot and every ten minutes, as the discount sweep does. */
export function startDayAutoPublish(app: { prisma: PrismaClient; log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void }; addHook: (name: "onClose", fn: () => Promise<void>) => unknown }) {
  const run = () =>
    autoPublishDays(app.prisma)
      .then((count) => { if (count) app.log.info({ count }, "Bay days published at the end of the day"); })
      .catch((error) => app.log.error({ err: error }, "Could not publish the bay days"));
  Promise.resolve().then(run).catch(() => undefined);
  const timer = setInterval(run, 10 * 60_000);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
}

/** The sign-off of one site's day, or "open" when it has none. */
export async function dayStatusOf(db: Pick<PrismaClient, "lubBayDay">, siteId: string, date: Date) {
  const row = await db.lubBayDay.findUnique({ where: { siteId_day: { siteId, day: date } }, select: { status: true } });
  return row?.status ?? "open";
}
