import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ApprovalType, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { created, success } from "../../shared/http/index.js";
import { idParamsSchema, parseInput, uuidSchema } from "../../shared/validation/index.js";
import { BusinessError, ConflictError, NotFoundError } from "../../utils/errors.js";
import {
  APPROVAL_LABEL, MAX_STEPS, approvalHandler, approvalKinds, hashToken, loadApprovalSteps, saveApprovalSteps, signsStep, stepCount, stepName,
  stepsSignedBy,
} from "./approvals.js";

const approvalTypes = Object.values(ApprovalType) as [ApprovalType, ...ApprovalType[]];

export const approverBodySchema = z.object({
  userId: uuidSchema,
  type: z.enum(approvalTypes),
  /** Which step they sign; 1 for kinds approved in one step. */
  step: z.coerce.number().int().min(1).default(1),
  /** Also emailed when something waits for them. */
  receiveEmail: z.boolean().default(false),
});
/** A configurable kind's steps, in order, by name. */
const stepsBodySchema = z.object({
  steps: z.array(z.string().trim().min(2, "Name each step").max(64)).max(MAX_STEPS)
    .refine((names) => new Set(names.map((n) => n.toLowerCase())).size === names.length, "Two steps have the same name"),
});
const typeParams = z.object({ type: z.enum(approvalTypes) });
const approverEmailSchema = z.object({ receiveEmail: z.boolean() });
const typeQuery = z.object({ type: z.enum(approvalTypes).optional() });
const tokenParams = z.object({ token: z.string().min(20).max(100) });
const linkDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().trim().max(2000).optional(),
}).refine((b) => b.decision !== "rejected" || (b.comment && b.comment.length > 0), { message: "Say why it is rejected", path: ["comment"] });

/** Who signs which step of which kind of document: the Approvals page, under General Settings. */
export class ModuleApprovers {
  constructor(private db: PrismaClient) {}

  async list(type?: ApprovalType) {
    const rows = await this.db.moduleApprover.findMany({
      where: type ? { type } : {},
      orderBy: [{ type: "asc" }, { step: "asc" }, { createdAt: "asc" }],
      select: {
        id: true, type: true, step: true, status: true, receiveEmail: true, createdAt: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
        creator: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    return rows.map((row) => ({ ...row, stepName: APPROVAL_STEPS_NAME(row.type, row.step), typeLabel: APPROVAL_LABEL[row.type] }));
  }

  /** The kinds of document this user approves (any step) — for the pages to show their buttons. */
  async mine(userId: string) {
    return [...new Set((await stepsSignedBy(this.db, userId)).map((row) => row.type))];
  }

  async add(userId: string, type: ApprovalType, step: number, createdBy: string, receiveEmail = false) {
    if (step > stepCount(type)) throw new BusinessError("APPROVAL_STEP", `${APPROVAL_LABEL[type]} have ${stepCount(type)} step(s)`);
    const user = await this.db.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } });
    if (!user) throw new NotFoundError("User");
    const existing = await this.db.moduleApprover.findUnique({ where: { userId_type_step: { userId, type, step } } });
    if (existing?.status === "active") {
      throw new ConflictError("APPROVER_EXISTS", `${user.firstName} ${user.lastName} already signs "${stepName(type, step)}" for ${APPROVAL_LABEL[type]}`);
    }
    // Switched back on rather than added twice: the row keeps its history.
    return existing
      ? this.db.moduleApprover.update({ where: { id: existing.id }, data: { status: "active", createdBy, receiveEmail } })
      : this.db.moduleApprover.create({ data: { userId, type, step, createdBy, receiveEmail } });
  }

  async setEmail(id: string, receiveEmail: boolean) {
    const row = await this.db.moduleApprover.findUnique({ where: { id }, select: { id: true } });
    if (!row) throw new NotFoundError("Approver");
    return this.db.moduleApprover.update({ where: { id }, data: { receiveEmail } });
  }

  async toggle(id: string) {
    const row = await this.db.moduleApprover.findUnique({ where: { id } });
    if (!row) throw new NotFoundError("Approver");
    return this.db.moduleApprover.update({ where: { id }, data: { status: row.status === "active" ? "inactive" : "active" } });
  }
}

const APPROVAL_STEPS_NAME = (type: ApprovalType, step: number) => {
  try { return stepName(type, step); } catch { return `Step ${step}`; }
};

/** `/api/v1/module-approvers` — who signs what. */
export const moduleApproverRoutes: FastifyPluginAsync = async (app) => {
  const approvers = new ModuleApprovers(app.prisma);
  // The configured steps, once the app is up; until then (or if the read fails) the defaults.
  app.addHook("onReady", async () => {
    await loadApprovalSteps(app.prisma).catch((error) => app.log.error({ error }, "Could not load the approval steps"));
  });
  const read = app.authorize("module.approvers.read", "module.approvers.manage");
  const edit = app.authorize("module.approvers.edit", "module.approvers.manage");
  app.get("/", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await approvers.list(parseInput(typeQuery, request.query).type)));
  /** Every kind of document and its steps, so the page draws them from one source. */
  app.get("/kinds", { preHandler: [app.authenticate] }, async () => success(approvalKinds()));
  /** The steps the caller signs. */
  app.get("/mine", { preHandler: [app.authenticate] }, async (request) => success(await stepsSignedBy(app.prisma, request.contextUser!.userId)));
  app.post("/", { preHandler: [app.authenticate, app.authorize("module.approvers.create", "module.approvers.manage")] }, async (request, reply) => {
    const body = parseInput(approverBodySchema, request.body);
    return created(reply, await approvers.add(body.userId, body.type, body.step, request.contextUser!.userId, body.receiveEmail));
  });
  /** Sets how many steps a configurable kind (loading orders, B2B Transfer/Re-Export) has, and their names. */
  app.put("/steps/:type", { preHandler: [app.authenticate, edit] }, async (request) =>
    success(await saveApprovalSteps(app.prisma, parseInput(typeParams, request.params).type,
      parseInput(stepsBodySchema, request.body).steps, request.contextUser!.userId)));
  app.put("/:id/email", { preHandler: [app.authenticate, edit] }, async (request) =>
    success(await approvers.setEmail(parseInput(idParamsSchema, request.params).id, parseInput(approverEmailSchema, request.body).receiveEmail)));
  app.put("/status/:id", { preHandler: [app.authenticate, edit] }, async (request) =>
    success(await approvers.toggle(parseInput(idParamsSchema, request.params).id)));
};

/**
 * `/api/v1/approval-links` — the emailed links. No login: the link itself is
 * the proof, so it is single-use, for one person, one step of one document,
 * and expires. It stops working the moment the document moves on, or the
 * person stops being that step's approver.
 */
export const approvalLinkRoutes: FastifyPluginAsync = async (app) => {
  const limited = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  const open = async (db: PrismaClient, token: string) => {
    const link = await db.approvalLink.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, firstName: true, lastName: true, isActive: true } } },
    });
    if (!link) throw new NotFoundError("Approval link");
    if (link.usedAt) throw new BusinessError("LINK_USED", "This link has already been used");
    if (link.expiresAt < new Date()) throw new BusinessError("LINK_EXPIRED", "This link has expired: open it in the app instead");
    if (!link.user.isActive || !(await signsStep(db, link.userId, link.type, link.step))) {
      throw new BusinessError("LINK_NOT_APPROVER", "You no longer sign this step");
    }
    const handler = approvalHandler(link.type);
    if (!handler) throw new NotFoundError("Approval");
    const document = await handler.describe(link.documentId);
    if (!document) throw new NotFoundError(APPROVAL_LABEL[link.type]);
    if (document.waitingStep !== link.step) {
      throw new BusinessError("LINK_MOVED_ON", `This has moved on since the email (${document.waitingStep ? `now at "${stepName(link.type, document.waitingStep)}"` : "closed"}): open it in the app`);
    }
    return { link, handler, document };
  };

  app.get("/:token", limited, async (request) => {
    const { link, document } = await open(app.prisma, parseInput(tokenParams, request.params).token);
    return success({
      kind: APPROVAL_LABEL[link.type], step: link.step, stepName: stepName(link.type, link.step),
      approver: `${link.user.firstName} ${link.user.lastName}`, expiresAt: link.expiresAt, ...document,
    });
  });

  app.post("/:token", limited, async (request) => {
    const { token } = parseInput(tokenParams, request.params);
    const body = parseInput(linkDecisionSchema, request.body);
    const { link, handler } = await open(app.prisma, token);
    // Claimed before acting, so two clicks cannot both act.
    const claimed = await app.prisma.approvalLink.updateMany({ where: { id: link.id, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count !== 1) throw new BusinessError("LINK_USED", "This link has already been used");
    try {
      await handler.decide(link.documentId, link.step, link.userId, body.decision, body.comment ?? null, true);
    } catch (error) {
      await app.prisma.approvalLink.update({ where: { id: link.id }, data: { usedAt: null } });
      throw error;
    }
    return success({ decision: body.decision, stepName: stepName(link.type, link.step), kind: APPROVAL_LABEL[link.type] });
  });
};
