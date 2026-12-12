import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { created, success } from "../../shared/http/index.js";
import { paginatedData, paginationArgs, orderByOf, sortQuerySchema } from "../../shared/pagination/index.js";
import { idParamsSchema, pagedDatesQuerySchema, parseInput, uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";

/**
 * Pump attendant losses (the old tbl_loss_pomp): what an attendant's money
 * came short by — or over, as a negative amount ("écart positif") — on a
 * shift, against what they sold. Recorded by the station, approved or rejected
 * by head office. Module ATTENDANT_LOSSES, prefix `attendant.losses`.
 */

const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const day = (s: string | Date) => new Date(`${typeof s === "string" ? s.slice(0, 10) : iso(s)}T00:00:00Z`);
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);

export const lossListSchema = pagedDatesQuerySchema.merge(sortQuerySchema).extend({
  siteId: uuidSchema.optional(), attendantId: uuidSchema.optional(), status: z.enum(["pending", "approved", "rejected"]).optional(),
  kind: z.enum(["short", "over"]).optional(),
});
export const lossBodySchema = z.object({
  siteId: uuidSchema, attendantId: uuidSchema.nullish(), shiftId: uuidSchema.nullish(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}/).transform((v) => v.slice(0, 10)),
  totalSales: z.coerce.number().min(0).max(1e13),
  /** Short is positive; over (more money than sales) is negative. */
  amount: z.coerce.number().refine((v) => v !== 0, "The amount short or over cannot be 0").refine((v) => Math.abs(v) < 1e13),
  quantity: z.coerce.number().nullish(), comment: text(2000),
});
export const lossDecideSchema = z.object({ decision: z.enum(["approved", "rejected"]), note: text(2000) })
  .refine((b) => b.decision === "approved" || (b.note && b.note.length >= 3), { path: ["note"], message: "Say why it is rejected" });

const person = { select: { id: true, firstName: true, lastName: true } } as const;
const lossSelect = {
  id: true, day: true, totalSales: true, amount: true, quantity: true, comment: true, status: true, decidedAt: true, decisionNote: true, createdAt: true,
  site: { select: { id: true, name: true } }, attendant: person, shift: { select: { id: true, shift: { select: { name: true } } } },
  creator: person, decider: person,
} satisfies Prisma.AttendantLossSelect;
const present = (r: Prisma.AttendantLossGetPayload<{ select: typeof lossSelect }>) => ({
  ...r, day: iso(r.day), totalSales: Number(r.totalSales), amount: Number(r.amount), quantity: r.quantity === null ? null : Number(r.quantity),
  shift: r.shift ? { id: r.shift.id, name: r.shift.shift?.name ?? null } : null,
});

export class AttendantLosses {
  constructor(private db: PrismaClient) {}
  private scope(actor: AuthUser, siteId?: string | null): { siteId?: string } {
    if (!isSiteBound(actor)) return siteId ? { siteId } : {};
    if (!actor.siteId) throw forbidden("Your account is not assigned to a station");
    if (siteId && siteId !== actor.siteId) throw forbidden("You can only see your own station's records");
    return { siteId: actor.siteId };
  }
  async list(query: z.infer<typeof lossListSchema>, actor: AuthUser) {
    const where: Prisma.AttendantLossWhereInput = {
      ...this.scope(actor, query.siteId), ...(query.status ? { status: query.status } : {}), ...(query.attendantId ? { attendantId: query.attendantId } : {}),
      ...(query.kind ? { amount: query.kind === "short" ? { gt: 0 } : { lt: 0 } } : {}),
      ...(query.startDate || query.endDate ? { day: { ...(query.startDate ? { gte: day(query.startDate) } : {}), ...(query.endDate ? { lte: day(query.endDate) } : {}) } } : {}),
    };
    const [rows, total, short, over] = await Promise.all([
      this.db.attendantLoss.findMany({ where, select: lossSelect, orderBy: orderByOf<Prisma.AttendantLossOrderByWithRelationInput>(query, {
        day: (dir) => ({ day: dir }), amount: (dir) => ({ amount: dir }), totalSales: (dir) => ({ totalSales: dir }),
        site: (dir) => ({ site: { name: dir } }), attendant: (dir) => ({ attendant: { firstName: dir } }), status: (dir) => ({ status: dir }),
      }, [{ day: "desc" }, { createdAt: "desc" }]), ...paginationArgs(query) }),
      this.db.attendantLoss.count({ where }),
      this.db.attendantLoss.aggregate({ where: { AND: [where, { amount: { gt: 0 } }] }, _sum: { amount: true } }),
      this.db.attendantLoss.aggregate({ where: { AND: [where, { amount: { lt: 0 } }] }, _sum: { amount: true } }),
    ]);
    return { ...paginatedData(rows.map(present), total, query), totals: { short: Number(short._sum.amount ?? 0), over: -Number(over._sum.amount ?? 0) } };
  }
  async find(id: string, actor: AuthUser) {
    const row = await this.db.attendantLoss.findFirst({ where: { id, ...this.scope(actor) }, select: lossSelect });
    if (!row) throw new NotFoundError("Attendant loss");
    return present(row);
  }
  /** The station's attendants and shifts, for the form. */
  async pickers(actor: AuthUser, siteId?: string) {
    const scoped = this.scope(actor, siteId).siteId ?? siteId;
    const [sites, attendants, shifts] = await Promise.all([
      this.db.tblSite.findMany({ where: scoped ? { id: scoped } : {}, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      scoped ? this.db.user.findMany({ where: { siteId: scoped, isActive: true }, select: { id: true, firstName: true, lastName: true }, orderBy: { firstName: "asc" } }) : [],
      scoped ? this.db.tblShiftSite.findMany({ where: { siteId: scoped }, select: { id: true, shift: { select: { name: true } } } }) : [],
    ]);
    return { sites, attendants, shifts: shifts.map((s) => ({ id: s.id, name: s.shift?.name ?? s.id })) };
  }
  async create(input: z.infer<typeof lossBodySchema>, actor: AuthUser) {
    this.scope(actor, input.siteId);
    if (input.attendantId && !(await this.db.user.findFirst({ where: { id: input.attendantId, siteId: input.siteId }, select: { id: true } }))) throw new BusinessError("LOSS_ATTENDANT", "That attendant does not work at this station");
    if (input.shiftId && !(await this.db.tblShiftSite.findFirst({ where: { id: input.shiftId, siteId: input.siteId }, select: { id: true } }))) throw new BusinessError("LOSS_SHIFT", "That shift is not one of this station's");
    const row = await this.db.attendantLoss.create({
      data: { siteId: input.siteId, attendantId: input.attendantId ?? null, shiftId: input.shiftId ?? null, day: day(input.day),
        totalSales: new Prisma.Decimal(input.totalSales), amount: new Prisma.Decimal(input.amount),
        quantity: input.quantity === null || input.quantity === undefined ? null : new Prisma.Decimal(input.quantity), comment: input.comment, createdBy: actor.userId },
      select: { id: true },
    });
    return this.find(row.id, actor);
  }
  async decide(id: string, decision: "approved" | "rejected", note: string | null, actor: AuthUser) {
    const done = await this.db.attendantLoss.updateMany({ where: { id, status: "pending", ...this.scope(actor) },
      data: { status: decision, decidedBy: actor.userId, decidedAt: new Date(), decisionNote: note } });
    if (done.count !== 1) throw new BusinessError("LOSS_DECIDED", "Only a record waiting for a decision can be approved or rejected");
    return this.find(id, actor);
  }
}

export const attendantLossRoutes: FastifyPluginAsync = async (app) => {
  const losses = new AttendantLosses(app.prisma);
  const read = app.authorize("attendant.losses.read", "attendant.losses.create", "attendant.losses.approve", "attendant.losses.manage");
  const make = app.authorize("attendant.losses.create", "attendant.losses.manage");
  const approve = app.authorize("attendant.losses.approve", "attendant.losses.manage");
  const id = (request: { params: unknown }) => parseInput(idParamsSchema, request.params).id;
  const actor = (request: FastifyRequest) => request.contextUser!;
  app.get("/", { preHandler: [app.authenticate, read] }, async (request) => success(await losses.list(parseInput(lossListSchema, request.query), actor(request))));
  app.get("/pickers", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await losses.pickers(actor(request), parseInput(z.object({ siteId: uuidSchema.optional() }), request.query).siteId)));
  app.get("/:id", { preHandler: [app.authenticate, read] }, async (request) => success(await losses.find(id(request), actor(request))));
  app.post("/", { preHandler: [app.authenticate, make] }, async (request, reply) => created(reply, await losses.create(parseInput(lossBodySchema, request.body), actor(request))));
  app.post("/:id/decide", { preHandler: [app.authenticate, approve] }, async (request) => {
    const b = parseInput(lossDecideSchema, request.body);
    return success(await losses.decide(id(request), b.decision, b.note, actor(request)));
  });
};
