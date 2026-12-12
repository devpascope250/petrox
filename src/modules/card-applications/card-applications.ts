import { sortedBy } from "../../shared/pagination/sorting.js";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import type { AuthUser } from "../../shared/auth/context-user.js";
import { created, success } from "../../shared/http/index.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { idParamsSchema, paginationQuerySchema, parseInput, uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";

/**
 * Card applications (the old tbl_card_application): a client asks for a number
 * of cards of a type, to collect at a station. Head office approves or rejects
 * it, then marks it delivered when the cards are handed over. A client's own
 * users ask and see only theirs. Module CARD_APPLICATIONS, prefix `card.applications`.
 */

const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
export const applicationListSchema = paginationQuerySchema.extend({
  clientId: uuidSchema.optional(), status: z.enum(["pending", "approved", "delivered", "rejected"]).optional(),
});
export const applicationBodySchema = z.object({
  clientId: uuidSchema, cardTypeId: uuidSchema.nullish(), quantity: z.coerce.number().int().min(1).max(10_000), siteId: uuidSchema.nullish(), comment: text(2000),
});
export const applicationDecideSchema = z.object({ status: z.enum(["approved", "delivered", "rejected"]), comment: text(2000) })
  .refine((b) => b.status !== "rejected" || (b.comment && b.comment.length >= 3), { path: ["comment"], message: "Say why it is rejected" });

const NEXT: Record<string, string[]> = { pending: ["approved", "rejected"], approved: ["delivered", "rejected"] };
const person = { select: { id: true, firstName: true, lastName: true } } as const;
const select = {
  id: true, quantity: true, status: true, comment: true, decidedAt: true, createdAt: true,
  client: { select: { id: true, name: true, clientCode: true } }, cardType: { select: { id: true, name: true } },
  site: { select: { id: true, name: true } }, creator: person, decider: person,
} satisfies Prisma.CardApplicationSelect;

const ownClient = (actor: AuthUser) => (actor.position === "clientAdmin" || actor.position === "clientUser" ? actor.clientId ?? "none" : null);

export class CardApplications {
  constructor(private db: PrismaClient) {}
  async list(query: z.infer<typeof applicationListSchema>, actor: AuthUser) {
    const own = ownClient(actor);
    if (own && query.clientId && query.clientId !== own) throw forbidden("You can only see your own company's applications");
    const where: Prisma.CardApplicationWhereInput = { ...(own ? { clientId: own } : query.clientId ? { clientId: query.clientId } : {}), ...(query.status ? { status: query.status } : {}) };
    const [rows, total] = await Promise.all([
      this.db.cardApplication.findMany({ where, select, orderBy: sortedBy("CardApplication", query, [{ createdAt: "desc" }]), ...paginationArgs(query) }),
      this.db.cardApplication.count({ where }),
    ]);
    return paginatedData(rows, total, query);
  }
  async pickers(actor: AuthUser) {
    const own = ownClient(actor);
    const [clients, cardTypes, sites] = await Promise.all([
      this.db.client.findMany({ where: { status: true, ...(own ? { id: own } : {}) }, select: { id: true, name: true, clientCode: true }, orderBy: { name: "asc" } }),
      this.db.cardType.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.tblSite.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    return { clients, cardTypes, sites };
  }
  async create(input: z.infer<typeof applicationBodySchema>, actor: AuthUser) {
    const own = ownClient(actor);
    if (own && input.clientId !== own) throw forbidden("You can only ask for your own company");
    const row = await this.db.cardApplication.create({ data: { ...input, cardTypeId: input.cardTypeId ?? null, siteId: input.siteId ?? null, createdBy: actor.userId }, select });
    return row;
  }
  async decide(id: string, status: "approved" | "delivered" | "rejected", comment: string | null, actor: AuthUser) {
    const row = await this.db.cardApplication.findUnique({ where: { id }, select: { status: true, comment: true } });
    if (!row) throw new NotFoundError("Card application");
    if (!NEXT[row.status]?.includes(status)) throw new BusinessError("APPLICATION_STEP", `A ${row.status} application cannot become ${status}`);
    const done = await this.db.cardApplication.updateMany({ where: { id, status: row.status },
      data: { status, decidedBy: actor.userId, decidedAt: new Date(), ...(comment ? { comment: row.comment ? `${row.comment}\n${comment}` : comment } : {}) } });
    if (done.count !== 1) throw new BusinessError("APPLICATION_MOVED", "Someone acted on it a moment ago: open it again");
    return this.db.cardApplication.findUniqueOrThrow({ where: { id }, select });
  }
}

export const cardApplicationRoutes: FastifyPluginAsync = async (app) => {
  const apps = new CardApplications(app.prisma);
  const read = app.authorize("card.applications.read", "card.applications.create", "card.applications.approve", "card.applications.manage");
  const make = app.authorize("card.applications.create", "card.applications.manage");
  const approve = app.authorize("card.applications.approve", "card.applications.manage");
  const actor = (request: FastifyRequest) => request.contextUser!;
  app.get("/", { preHandler: [app.authenticate, read] }, async (request) => success(await apps.list(parseInput(applicationListSchema, request.query), actor(request))));
  app.get("/pickers", { preHandler: [app.authenticate, read] }, async (request) => success(await apps.pickers(actor(request))));
  app.post("/", { preHandler: [app.authenticate, make] }, async (request, reply) => created(reply, await apps.create(parseInput(applicationBodySchema, request.body), actor(request))));
  app.post("/:id/decide", { preHandler: [app.authenticate, approve] }, async (request) => {
    const b = parseInput(applicationDecideSchema, request.body);
    return success(await apps.decide(parseInput(idParamsSchema, request.params).id, b.status, b.comment, actor(request)));
  });
};
