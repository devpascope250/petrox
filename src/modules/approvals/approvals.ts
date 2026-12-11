import { createHash, randomBytes } from "node:crypto";
import type { ApprovalDecisionKind, ApprovalType, Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { emailService } from "../../utils/emailService.js";
import { BusinessError, forbidden } from "../../utils/errors.js";
import { notify } from "../notices/notices.js";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Approvals, for every kind of document that is approved.
 *
 * Each kind has its steps, in order, named as the old system named them. An
 * approver (ModuleApprover) is named for one step of one kind; a person may
 * hold several. A step is signed only after the one before it. Rejecting at
 * any step ends the document. Every decision is written once to
 * ApprovalDecision and never changed. The document itself keeps how many
 * steps have signed (`approvalStep`) and does its own work at the last one.
 */
export const APPROVAL_STEPS: Record<ApprovalType, readonly string[]> = {
  LUBBAY_RECEIPT: ["Approve"],
  LUBBAY_TRANSFER: ["Approve"],
  LUBBAY_COUNT: ["Approve"],
  LUBBAY_SALE: ["Approve"],
  LUBBAY_B2B: ["Approve"],
  LUBBAY_REQUISITION: ["Approve"],
  WALLET_DEPOSIT: ["Primary approval", "Secondary approval", "Final approval"],
  FUEL_REQUISITION: ["Review", "Verify", "Approve", "Finalize"],
  CLIENT_INVOICE: ["Verify", "Approve"],
  EXPENSE: ["Verify", "Approve"],
};

export const APPROVAL_LABEL: Record<ApprovalType, string> = {
  LUBBAY_RECEIPT: "LubBay orders (P.Os and opening stock)",
  LUBBAY_TRANSFER: "LubBay transfer items",
  LUBBAY_COUNT: "LubBay stock evaluation",
  LUBBAY_SALE: "LubBay bay sales",
  LUBBAY_B2B: "LubBay B2B orders",
  LUBBAY_REQUISITION: "LubBay requisitions",
  WALLET_DEPOSIT: "Wallet deposits",
  FUEL_REQUISITION: "Fuel requisitions",
  CLIENT_INVOICE: "Client invoices",
  EXPENSE: "Station expenses",
};

export const approvalKinds = () =>
  (Object.keys(APPROVAL_STEPS) as ApprovalType[]).map((type) => ({
    type, label: APPROVAL_LABEL[type], steps: APPROVAL_STEPS[type].map((name, i) => ({ step: i + 1, name })),
  }));

export const stepCount = (type: ApprovalType) => APPROVAL_STEPS[type].length;

export function stepName(type: ApprovalType, step: number) {
  const name = APPROVAL_STEPS[type][step - 1];
  if (!name) throw new BusinessError("APPROVAL_STEP", `${APPROVAL_LABEL[type]} have no step ${step}`);
  return name;
}

/** Whether this person signs this step of this kind. */
export async function signsStep(db: Db, userId: string, type: ApprovalType, step: number) {
  return Boolean(await db.moduleApprover.findFirst({
    where: { userId, type, step, status: "active", user: { isActive: true } }, select: { id: true },
  }));
}

export async function assertSignsStep(db: Db, userId: string, type: ApprovalType, step: number) {
  if (!(await signsStep(db, userId, type, step))) {
    throw forbidden(`You do not sign "${stepName(type, step)}" for ${APPROVAL_LABEL[type]}. Ask to be added on the Approvals page.`);
  }
}

/** The steps this person signs, per kind — for the pages to show their buttons. */
export async function stepsSignedBy(db: Db, userId: string) {
  const rows = await db.moduleApprover.findMany({ where: { userId, status: "active" }, select: { type: true, step: true } });
  return rows;
}

/** Writes one decision. Called inside the transaction that acts on it. */
export function recordDecision(db: Db, decision: {
  type: ApprovalType; documentId: string; step: number; userId: string; decision: ApprovalDecisionKind;
  comment?: string | null; viaEmail?: boolean; at?: Date;
}) {
  return db.approvalDecision.create({
    data: {
      type: decision.type, documentId: decision.documentId, step: decision.step, stepName: stepName(decision.type, decision.step),
      userId: decision.userId, decision: decision.decision, comment: decision.comment ?? null, viaEmail: decision.viaEmail ?? false,
      ...(decision.at ? { createdAt: decision.at } : {}),
    },
  });
}

/** A document's decisions, oldest first. */
export function decisionsOf(db: Db, type: ApprovalType, documentId: string) {
  return db.approvalDecision.findMany({
    where: { type, documentId }, orderBy: [{ createdAt: "asc" }, { step: "asc" }],
    select: { id: true, step: true, stepName: true, decision: true, comment: true, viaEmail: true, createdAt: true,
      user: { select: { id: true, firstName: true, lastName: true } } },
  });
}

/** Who signs a step: active approvers whose account is active. */
export async function stepApprovers(db: Db, type: ApprovalType, step: number) {
  const rows = await db.moduleApprover.findMany({
    where: { type, step, status: "active", user: { isActive: true } },
    select: { receiveEmail: true, user: { select: { id: true, email: true, firstName: true } } },
  });
  return rows.map((row) => ({ ...row.user, receiveEmail: row.receiveEmail }));
}

export type StepCall = {
  type: ApprovalType; documentId: string; step: number; title: string; description: string; link: string; createdBy?: string | null;
};

/**
 * Tells the approvers of the step a document now waits for: a notice under
 * the bell, inside the transaction. Returns the call to pass to
 * `emailStepApprovers` once the transaction has committed.
 */
export async function announceStep(db: Db, call: StepCall) {
  const approvers = await stepApprovers(db, call.type, call.step);
  await notify(db, {
    type: call.type, title: call.title, description: `${stepName(call.type, call.step)}: ${call.description}`,
    link: call.link, createdBy: call.createdBy, userIds: approvers.map((a) => a.id),
  });
  return call;
}

const LINK_DAYS = 3;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Emails each approver of the step who asked for emails a single-use link to
 * approve or reject it from the email, as the old system did. Called after
 * commit; a failed address is logged and never fails the work.
 */
export async function emailStepApprovers(db: Db, call: StepCall | null | undefined) {
  if (!call) return [];
  const to = (await stepApprovers(db, call.type, call.step)).filter((a) => a.receiveEmail && a.email && a.id !== call.createdBy);
  const sent: string[] = [];
  for (const approver of to) {
    try {
      const token = randomBytes(32).toString("base64url");
      await db.approvalLink.create({
        data: {
          tokenHash: hashToken(token), type: call.type, documentId: call.documentId, step: call.step, userId: approver.id,
          expiresAt: new Date(Date.now() + LINK_DAYS * 86_400_000),
        },
      });
      await emailService.sendNoticeEmail(approver.email, approver.firstName, {
        title: call.title,
        description: `${stepName(call.type, call.step)}: ${call.description}\n\nThe button below works once, only for you, for ${LINK_DAYS} days.`,
        actionPath: `/approval-link/${token}`, actionLabel: "Approve or reject",
      });
      sent.push(approver.email);
    } catch (error) {
      console.error(`Could not email ${approver.email} about "${call.title}":`, error);
    }
  }
  return sent;
}

/** What one kind of document tells and does, so an emailed link can act on it. */
export interface ApprovalHandler {
  /** The document as the link's page shows it, and the step it waits for (null once closed). */
  describe(documentId: string): Promise<{ title: string; facts: Array<[string, string]>; waitingStep: number | null; link: string } | null>;
  decide(documentId: string, step: number, userId: string, decision: "approved" | "rejected", comment: string | null, viaEmail: boolean): Promise<unknown>;
}

const handlers = new Map<ApprovalType, ApprovalHandler>();
export const registerApprovalHandler = (type: ApprovalType, handler: ApprovalHandler) => { handlers.set(type, handler); };
export const approvalHandler = (type: ApprovalType) => handlers.get(type);
