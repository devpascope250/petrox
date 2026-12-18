import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { currentPeriod, nextDocumentNumber } from "../../shared/numbering/document-number.js";
import { orderByOf, paginatedData, paginationArgs, sortQuerySchema } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { notify, usersWithPermission } from "../notices/notices.js";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const round = (n: number) => Math.round(n * 100) / 100;
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
const day = z.coerce.date("Choose the day").transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`));
const LINK = "/pump-tests";
/** Who decides a test: `pump.tests.manage` (old: Strategic Management). */
const DECIDERS = ["pump.tests.manage"];

export const pumpTestListSchema = pagedDatesQuerySchema.merge(sortQuerySchema).extend({
  siteId: uuidSchema.optional(),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});
export const pumpTestOptionsSchema = z.object({ siteId: uuidSchema.optional(), date: day });
/** Litres, or the amount in francs as the old form asked (litres = amount ÷ the reading's price). */
const quantity = {
  litres: z.coerce.number().positive("Enter the litres tested").max(100_000).optional(),
  amount: z.coerce.number().positive("Enter the amount").max(1e10).optional(),
};
export const pumpTestBodySchema = z.object({ pumpIndexId: uuidSchema, ...quantity, note: text(2000), documentUrl: text(512) })
  .refine((b) => b.litres !== undefined || b.amount !== undefined, { path: ["litres"], message: "Enter the litres tested, or their amount" });
export const pumpTestUpdateSchema = z.object({ ...quantity, note: text(2000), documentUrl: text(512) })
  .refine((b) => b.litres !== undefined || b.amount !== undefined, { path: ["litres"], message: "Enter the litres tested, or their amount" });
export const pumpTestDecideSchema = z.object({ decision: z.enum(["approved", "rejected"]), note: text(2000) })
  .refine((b) => b.decision === "approved" || (b.note && b.note.length >= 3), { path: ["note"], message: "Say why it is rejected" });

const person = { select: { id: true, firstName: true, lastName: true } } as const;
const testSelect = {
  id: true, testNo: true, dateOn: true, litres: true, unitPrice: true, amount: true, documentUrl: true, note: true,
  status: true, createdAt: true, decidedAt: true, decisionNote: true, pumpIndexId: true,
  site: { select: { id: true, name: true } }, pump: { select: { id: true, name: true } }, nozzle: { select: { id: true, name: true } },
  item: { select: { id: true, name: true } }, shiftSite: { select: { id: true, shift: { select: { name: true } } } },
  attendant: person, creator: person, decider: person,
} satisfies Prisma.PumpTestSelect;
type Row = Prisma.PumpTestGetPayload<{ select: typeof testSelect }>;
const present = ({ litres, unitPrice, amount, shiftSite, dateOn, ...row }: Row) => ({
  ...row, dateOn: dateOn.toISOString().slice(0, 10), litres: Number(litres), unitPrice: Number(unitPrice), amount: Number(amount),
  shift: shiftSite ? { id: shiftSite.id, name: shiftSite.shift.name } : null,
});

/**
 * Pump tests (the old "Transfer / Test pump" page): fuel drawn through a
 * nozzle to check its meter, then poured back into the tank. The site records
 * it against the shift's pump index reading — the reading gives the nozzle,
 * attendant and price — with a photo; central approves or rejects it.
 *
 * The meter counted those litres, so a test comes off the cash the station
 * owes (cash reports, the Feuille de Tour – Piste) while it waits and once
 * approved; a rejected one is owed again. The tank never lost the fuel, so
 * the tank ledger does not move. A site's people see only their sites' tests.
 */
export class PumpTests {
  constructor(private db: PrismaClient) {}

  /** The sites a site-bound user works at; undefined for head office. */
  private async sitesOf(actor: AuthUser) {
    if (!isSiteBound(actor)) return undefined;
    const assigned = await this.db.userSites.findMany({ where: { userId: actor.userId, status: "active" }, select: { siteId: true } });
    return [...new Set([actor.siteId, ...assigned.map((a) => a.siteId)].filter((id): id is string => Boolean(id)))];
  }

  private async assertSite(siteId: string, actor: AuthUser) {
    const mine = await this.sitesOf(actor);
    if (mine && !mine.includes(siteId)) throw forbidden("That site is not yours");
  }

  async list(query: z.infer<typeof pumpTestListSchema>, actor: AuthUser) {
    const mine = await this.sitesOf(actor);
    const where: Prisma.PumpTestWhereInput = {
      dateOn: { gte: query.startDate, lte: query.endDate },
      ...(mine ? { siteId: { in: mine } } : {}),
      ...(query.siteId ? { siteId: query.siteId } : {}),
    };
    const listed: Prisma.PumpTestWhereInput = {
      ...where,
      ...(query.status ? { status: query.status } : {}),
      ...(query.search ? { OR: [
        { testNo: { contains: query.search } }, { site: { name: { contains: query.search } } }, { nozzle: { name: { contains: query.search } } },
        { attendant: { OR: [{ firstName: { contains: query.search } }, { lastName: { contains: query.search } }] } },
      ] } : {}),
    };
    const [rows, total, byStatus] = await Promise.all([
      this.db.pumpTest.findMany({ ...paginationArgs(query), where: listed, select: testSelect, orderBy: orderByOf<Prisma.PumpTestOrderByWithRelationInput>(query, {
        testNo: (dir) => ({ testNo: dir }), dateOn: (dir) => ({ dateOn: dir }), litres: (dir) => ({ litres: dir }), amount: (dir) => ({ amount: dir }),
        status: (dir) => ({ status: dir }), "site.name": (dir) => ({ site: { name: dir } }),
      }, [{ dateOn: "desc" }, { createdAt: "desc" }]) }),
      this.db.pumpTest.count({ where: listed }),
      this.db.pumpTest.groupBy({ by: ["status"], where, _count: { _all: true }, _sum: { litres: true, amount: true } }),
    ]);
    const summary = Object.fromEntries(byStatus.map((s) => [s.status, { count: s._count._all, litres: Number(s._sum.litres ?? 0), amount: Number(s._sum.amount ?? 0) }]));
    return { ...paginatedData(rows.map(present), total, query), summary };
  }

  async find(id: string, actor: AuthUser) {
    const row = await this.db.pumpTest.findUnique({ where: { id }, select: testSelect });
    if (!row) throw new NotFoundError("Pump test");
    await this.assertSite(row.site.id, actor);
    return present(row);
  }

  /**
   * What can be tested on a day: the site's pump index readings of that day,
   * each with its litres, price, attendant and what is already tested on it.
   */
  async options(query: z.infer<typeof pumpTestOptionsSchema>, actor: AuthUser) {
    const mine = await this.sitesOf(actor);
    const siteId = mine ? (query.siteId && mine.includes(query.siteId) ? query.siteId : mine[0]) : query.siteId;
    const sites = await this.db.tblSite.findMany({
      where: mine ? { id: { in: mine } } : { pumpIndexes: { some: {} } },
      select: { id: true, name: true }, orderBy: { name: "asc" },
    });
    if (!siteId) return { sites, siteId: null, readings: [] };
    const readings = await this.db.pumpIndex.findMany({
      where: { siteId, dateOn: query.date },
      select: {
        id: true, startIndex: true, endIndex: true, sellingPrice: true, pump: { select: { id: true, name: true } }, nozzle: { select: { id: true, name: true } },
        item: { select: { id: true, name: true } }, shiftSite: { select: { id: true, shift: { select: { name: true } } } }, attendant: person,
        pumpTests: { where: { status: { not: "rejected" } }, select: { litres: true } },
      },
      orderBy: [{ shiftSite: { shift: { name: "asc" } } }, { pump: { name: "asc" } }, { nozzle: { name: "asc" } }],
    });
    return {
      sites, siteId,
      readings: readings.map(({ startIndex, endIndex, sellingPrice, pumpTests, shiftSite, ...r }) => {
        const litres = round(Number(endIndex) - Number(startIndex));
        const tested = round(pumpTests.reduce((s, t) => s + Number(t.litres), 0));
        return { ...r, shift: { id: shiftSite.id, name: shiftSite.shift.name }, litres, price: Number(sellingPrice), tested, closed: litres > 0 };
      }),
    };
  }

  /** The reading a test is drawn from, and the litres it may still take. */
  private async reading(pumpIndexId: string, actor: AuthUser, except?: string) {
    const r = await this.db.pumpIndex.findUnique({
      where: { id: pumpIndexId },
      select: {
        id: true, siteId: true, pumpId: true, nozzleId: true, itemId: true, shiftSiteId: true, dateOn: true, attendantId: true,
        startIndex: true, endIndex: true, sellingPrice: true, nozzle: { select: { name: true } },
        pumpTests: { where: { status: { not: "rejected" }, ...(except ? { id: { not: except } } : {}) }, select: { litres: true } },
      },
    });
    if (!r) throw new NotFoundError("Pump index reading");
    await this.assertSite(r.siteId, actor);
    const counted = Number(r.endIndex) - Number(r.startIndex);
    if (!(counted > 0)) throw new BusinessError("PUMP_TEST_OPEN_READING", `Enter the closing index of ${r.nozzle.name} for that shift first: the test comes out of what the meter counted`);
    const left = round(counted - r.pumpTests.reduce((s, t) => s + Number(t.litres), 0));
    return { ...r, left };
  }

  private litresOf(body: { litres?: number; amount?: number }, price: Prisma.Decimal, left: number, nozzle: string) {
    const litres = body.litres !== undefined ? round(body.litres) : Number(price) > 0 ? round(body.amount! / Number(price)) : NaN;
    if (!(litres > 0)) throw new BusinessError("PUMP_TEST_LITRES", "The reading has no price: enter the litres tested");
    if (litres > left + 0.001) throw new BusinessError("PUMP_TEST_TOO_MUCH", `${nozzle} counted only ${left} L more that shift: a test cannot be more than the meter counted`);
    return litres;
  }

  async create(body: z.infer<typeof pumpTestBodySchema>, actor: AuthUser) {
    const r = await this.reading(body.pumpIndexId, actor);
    const litres = this.litresOf(body, r.sellingPrice, r.left, r.nozzle.name);
    const id = await this.db.$transaction(async (tx) => {
      const testNo = await nextDocumentNumber(tx, { name: "pump-test", period: currentPeriod(), prefix: "PT" });
      const row = await tx.pumpTest.create({
        data: {
          testNo, siteId: r.siteId, pumpIndexId: r.id, pumpId: r.pumpId, nozzleId: r.nozzleId, itemId: r.itemId, shiftSiteId: r.shiftSiteId,
          dateOn: r.dateOn, attendantId: r.attendantId, litres: D(litres), unitPrice: r.sellingPrice, amount: D(litres).mul(r.sellingPrice).toDecimalPlaces(2),
          documentUrl: body.documentUrl, note: body.note, createdBy: actor.userId,
        },
        select: { id: true, testNo: true, site: { select: { name: true } } },
      });
      await notify(tx, {
        type: "pumpTest", title: `${row.testNo} waits for approval`, link: LINK, createdBy: actor.userId,
        description: `${row.site.name}: ${litres} L tested on ${r.nozzle.name}, ${r.dateOn.toISOString().slice(0, 10)}`,
        userIds: await usersWithPermission(tx, DECIDERS),
      });
      return row.id;
    });
    return this.find(id, actor);
  }

  /** While it waits: the litres, note or photo. */
  async update(id: string, body: z.infer<typeof pumpTestUpdateSchema>, actor: AuthUser) {
    const current = await this.find(id, actor);
    if (current.status !== "pending") throw new BusinessError("PUMP_TEST_DECIDED", `${current.testNo} is ${current.status} and can no longer change`);
    if (!current.pumpIndexId) throw new BusinessError("PUMP_TEST_OLD", `${current.testNo} came from the old system and has no reading`);
    const r = await this.reading(current.pumpIndexId, actor, id);
    const litres = this.litresOf(body, r.sellingPrice, r.left, r.nozzle.name);
    const changed = await this.db.pumpTest.updateMany({
      where: { id, status: "pending" },
      data: { litres: D(litres), amount: D(litres).mul(r.sellingPrice).toDecimalPlaces(2), note: body.note, ...(body.documentUrl ? { documentUrl: body.documentUrl } : {}) },
    });
    if (!changed.count) throw new BusinessError("PUMP_TEST_DECIDED", `${current.testNo} was decided a moment ago`);
    return this.find(id, actor);
  }

  async decide(id: string, body: z.infer<typeof pumpTestDecideSchema>, actor: AuthUser) {
    const current = await this.find(id, actor);
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.pumpTest.updateMany({
        where: { id, status: "pending" },
        data: { status: body.decision, decidedBy: actor.userId, decidedAt: new Date(), decisionNote: body.note },
      });
      if (!claimed.count) throw new BusinessError("PUMP_TEST_DECIDED", `${current.testNo} is already ${current.status}`);
      await notify(tx, {
        type: "pumpTest", link: LINK, createdBy: actor.userId,
        title: `${current.testNo} ${body.decision}`,
        description: body.decision === "approved"
          ? `${current.litres} L on ${current.nozzle.name} (${current.dateOn}) approved`
          : `${current.litres} L on ${current.nozzle.name} (${current.dateOn}) rejected: ${body.note} — its ${current.amount} is owed again`,
        userIds: [current.creator.id],
      });
    });
    return this.find(id, actor);
  }
}

/** Tests not rejected, by site and day: what the meters counted that is not money owed. */
export async function testedAmounts(db: Pick<PrismaClient, "pumpTest">, siteIds: string[], from: Date, to: Date) {
  const rows = await db.pumpTest.groupBy({
    by: ["siteId", "dateOn"], where: { siteId: { in: siteIds }, status: { not: "rejected" }, dateOn: { gte: from, lte: to } },
    _sum: { amount: true, litres: true },
  });
  return rows.map((r) => ({ siteId: r.siteId, dateOn: r.dateOn, amount: Number(r._sum.amount ?? 0), litres: Number(r._sum.litres ?? 0) }));
}


