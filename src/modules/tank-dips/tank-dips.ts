import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, ConflictError, NotFoundError, forbidden } from "../../utils/errors.js";
import { paginatedData, paginationArgs, orderByOf, sortQuerySchema } from "../../shared/pagination/index.js";
import { pagedDatesQuerySchema, uuidSchema } from "../../shared/validation/index.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";

const day = z.coerce.date("Choose the day").transform((d) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`));
const note = z.string().trim().max(2000).optional().nullable().transform((v) => v || null);
const level = z.coerce.number("Enter the litres").min(0, "A level cannot be negative").max(1e9);

export const tankDipListSchema = pagedDatesQuerySchema.merge(sortQuerySchema).extend({
  siteId: uuidSchema.optional(),
  cuveId: uuidSchema.optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
});
export const tankDipBodySchema = z.object({ cuveId: uuidSchema, day, shiftSiteId: uuidSchema.nullable().optional(), level, note });
export const tankDipUpdateSchema = z.object({ level, note });

const userName = { select: { id: true, firstName: true, lastName: true } } as const;
const dipSelect = {
  id: true, day: true, level: true, note: true, createdAt: true, updatedAt: true,
  cuve: { select: { id: true, name: true, maximum: true, item: { select: { id: true, name: true } }, site: { select: { id: true, name: true } } } },
  shiftSite: { select: { id: true, shift: { select: { name: true } } } },
  creator: userName, updater: userName,
} satisfies Prisma.TankDipSelect;

const present = ({ level, cuve, shiftSite, ...row }: Prisma.TankDipGetPayload<{ select: typeof dipSelect }>) => ({
  ...row, level: Number(level), cuve: { ...cuve, maximum: Number(cuve.maximum) },
  shift: shiftSite ? { id: shiftSite.id, name: shiftSite.shift.name } : null,
});

/**
 * Tank dips: litres measured in a tank at the end of a day (and shift). A
 * record, never a movement — the balance moves with deliveries and sales, and
 * dips are what it is reconciled against. Never deleted; a correction keeps
 * who made it. A site's people see and dip only their own site's tanks.
 */
export class TankDips {
  constructor(private db: PrismaClient) {}

  private async siteOf(actor: AuthUser) {
    if (!isSiteBound(actor)) return undefined;
    const assigned = await this.db.userSites.findMany({ where: { userId: actor.userId, status: "active" }, select: { siteId: true } });
    return [...new Set([actor.siteId, ...assigned.map((a) => a.siteId)].filter((id): id is string => Boolean(id)))];
  }

  async list(query: z.infer<typeof tankDipListSchema>, actor: AuthUser) {
    const mine = await this.siteOf(actor);
    const where: Prisma.TankDipWhereInput = {
      day: { gte: query.startDate, lte: query.endDate },
      ...(query.cuveId ? { cuveId: query.cuveId } : {}),
      cuve: {
        ...(mine ? { siteId: { in: mine } } : {}),
        ...(query.siteId ? { siteId: query.siteId } : {}),
        ...(query.search ? { OR: [{ name: { contains: query.search } }, { site: { name: { contains: query.search } } }, { item: { name: { contains: query.search } } }] } : {}),
      },
    };
    const [rows, total] = await this.db.$transaction([
      this.db.tankDip.findMany({ ...paginationArgs(query), where, select: dipSelect, orderBy: orderByOf<Prisma.TankDipOrderByWithRelationInput>(query, {
        day: (dir) => ({ day: dir }), level: (dir) => ({ level: dir }),
        tank: (dir) => ({ cuve: { name: dir } }), site: (dir) => ({ cuve: { site: { name: dir } } }),
      }, [{ day: "desc" }, { createdAt: "desc" }]) }),
      this.db.tankDip.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  /** The tanks one may dip, each with its site's shifts. */
  async options(actor: AuthUser) {
    const mine = await this.siteOf(actor);
    const tanks = await this.db.tblCuve.findMany({
      where: { status: "active", ...(mine ? { siteId: { in: mine } } : {}) },
      select: {
        id: true, name: true, maximum: true, balance: true, item: { select: { id: true, name: true } },
        site: { select: { id: true, name: true, tblShiftSites: { where: { status: 1 }, select: { id: true, shift: { select: { name: true } } } } } },
      },
      orderBy: [{ site: { name: "asc" } }, { name: "asc" }],
    });
    return tanks.map(({ site: { tblShiftSites, ...site }, ...tank }) => ({
      ...tank, maximum: Number(tank.maximum), balance: Number(tank.balance), site,
      shifts: tblShiftSites.map((s) => ({ id: s.id, name: s.shift.name })),
    }));
  }

  private async tank(cuveId: string, actor: AuthUser) {
    const tank = await this.db.tblCuve.findUnique({ where: { id: cuveId }, select: { id: true, name: true, siteId: true, maximum: true, status: true } });
    if (!tank) throw new NotFoundError("Tank");
    const mine = await this.siteOf(actor);
    if (mine && !mine.includes(tank.siteId)) throw forbidden(`${tank.name} is not at your site`);
    return tank;
  }

  private checkLevel(tank: { name: string; maximum: Prisma.Decimal }, value: number) {
    if (Number(tank.maximum) > 0 && value > Number(tank.maximum)) {
      throw new BusinessError("TANK_DIP_OVER", `${tank.name} holds at most ${Number(tank.maximum)} L; ${value} L was entered`);
    }
  }

  async create(body: z.infer<typeof tankDipBodySchema>, actor: AuthUser) {
    const tank = await this.tank(body.cuveId, actor);
    if (tank.status !== "active") throw new BusinessError("TANK_INACTIVE", `${tank.name} is switched off`);
    this.checkLevel(tank, body.level);
    if (body.day.getTime() > Date.now()) throw new BusinessError("TANK_DIP_FUTURE", "A dip cannot be for a day that has not come");
    if (body.shiftSiteId) {
      const shift = await this.db.tblShiftSite.findUnique({ where: { id: body.shiftSiteId }, select: { siteId: true } });
      if (!shift || shift.siteId !== tank.siteId) throw new BusinessError("TANK_DIP_SHIFT", "That shift is not one of this site's");
    }
    const twin = await this.db.tankDip.findFirst({ where: { cuveId: tank.id, day: body.day, shiftSiteId: body.shiftSiteId ?? null }, select: { id: true } });
    if (twin) throw new ConflictError("TANK_DIP_EXISTS", `${tank.name} is already dipped for that day and shift: correct that dip instead`);
    const row = await this.db.tankDip.create({
      data: { cuveId: tank.id, day: body.day, shiftSiteId: body.shiftSiteId ?? null, level: new Prisma.Decimal(body.level), note: body.note, createdBy: actor.userId },
      select: dipSelect,
    });
    return present(row);
  }

  /** A correction: the level or note, saying who corrected it. */
  async update(id: string, body: z.infer<typeof tankDipUpdateSchema>, actor: AuthUser) {
    const current = await this.db.tankDip.findUnique({ where: { id }, select: { cuveId: true } });
    if (!current) throw new NotFoundError("Dip");
    const tank = await this.tank(current.cuveId, actor);
    this.checkLevel(tank, body.level);
    const row = await this.db.tankDip.update({
      where: { id }, data: { level: new Prisma.Decimal(body.level), note: body.note, updatedBy: actor.userId }, select: dipSelect,
    });
    return present(row);
  }
}
