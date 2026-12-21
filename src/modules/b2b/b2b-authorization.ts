import type { ApprovalType, B2BOrderType, Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { APPROVAL_LABEL, signsStep, stepApprovers, stepCount, stepName } from "../approvals/approvals.js";
import { notify, usersWithPermission } from "../notices/notices.js";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Signing B2B orders.
 *
 * Transfer and Re-Export orders each have their steps, set on the Approvals
 * page with the people who sign each step ("B2B Transfer orders", "B2B
 * Re-Export orders"). Steps are signed in order, one signature a step, never
 * two by the same person; once the last has signed, the order may be approved
 * and its stock drawn. A type with no steps set needs no signature.
 *
 * Only TRANSFER and RE-EXPORT are signed. LEND and REPAY keep the single
 * approve step.
 *
 * Each signature is copied from the signer's profile as it is given, with
 * their name and the step's name, so a document printed later is the one signed.
 */

export const SIGNED_TYPES = ["transfer", "reExport"] as const;
const isSigned = (type: B2BOrderType) => (SIGNED_TYPES as readonly string[]).includes(type);

/** The Approvals kind an order type is signed under. */
export const kindOf = (type: B2BOrderType): ApprovalType | null =>
  type === "transfer" ? "B2B_TRANSFER" : type === "reExport" ? "B2B_RE_EXPORT" : null;

/** The steps an order of this type must be signed at, in order. */
function requiredSteps(type: B2BOrderType) {
  const kind = kindOf(type);
  if (!kind) return [];
  return Array.from({ length: stepCount(kind) }, (_, i) => ({ step: i + 1, name: stepName(kind, i + 1) }));
}

/**
 * Where an order stands: each step, and the signature against it if given. A
 * signature on a step since removed is still shown — it was given — but no
 * longer counts towards what is required.
 */
export async function authorizationState(db: Db, order: { id: string; type: B2BOrderType }) {
  const required = requiredSteps(order.type);
  const signatures = await db.b2BOrderAuthorizer.findMany({
    where: { orderId: order.id },
    orderBy: [{ level: "asc" }, { createdAt: "asc" }],
    select: { id: true, level: true, roleName: true, signedName: true, signatureUrl: true, createdAt: true },
  });
  const byStep = new Map(signatures.map((signature) => [signature.level, signature]));
  const slots = required.map((step) => ({
    step: step.step,
    level: step.step,
    roleName: step.name,
    signature: byStep.get(step.step) ?? null,
  }));
  return {
    signed: isSigned(order.type),
    slots,
    /** Signatures that no longer have a step (steps were removed since). */
    others: signatures.filter((signature) => signature.level > required.length),
    signedCount: slots.filter((slot) => slot.signature).length,
    requiredCount: slots.length,
    complete: slots.every((slot) => slot.signature),
  };
}

/** Refuses approving an order still waiting for a signature. */
export async function assertAuthorized(db: Db, order: { id: string; type: B2BOrderType; orderNo: string }) {
  const state = await authorizationState(db, order);
  if (!state.complete) {
    const next = state.slots.find((slot) => !slot.signature)!;
    throw new BusinessError("AUTHORIZATION_PENDING",
      `${order.orderNo} is signed ${state.signedCount} of ${state.requiredCount}; ` +
      `"${next.roleName}" (step ${next.step}) has not signed yet`);
  }
}

/**
 * Signs the step the order waits for. Refused when the caller is not named
 * for that step, has already signed this order, or has no signature on their
 * profile, since there would be nothing to put on the document.
 */
export function signOrder(db: PrismaClient, orderId: string, userId: string) {
  return db.$transaction(async (tx) => {
    const order = await tx.b2BOrder.findUnique({
      where: { id: orderId }, select: { id: true, type: true, status: true, orderNo: true },
    });
    if (!order) throw new NotFoundError("B2B order");
    const kind = kindOf(order.type);
    if (!kind || !isSigned(order.type)) throw new BusinessError("NOT_SIGNED", "Only Transfer and Re-Export orders are signed");
    if (order.status !== "pending") throw new BusinessError("B2B_ORDER_DECIDED", `This order is already ${order.status}`);

    const state = await authorizationState(tx, order);
    const next = state.slots.find((slot) => !slot.signature);
    if (!next) throw new BusinessError("ALREADY_SIGNED", `Every step has signed ${order.orderNo}`);
    if (await tx.b2BOrderAuthorizer.findUnique({ where: { orderId_userId: { orderId, userId } } })) {
      throw new BusinessError("ALREADY_SIGNED", `You have already signed ${order.orderNo}`);
    }
    if (!(await signsStep(tx, userId, kind, next.step))) {
      throw forbidden(`${order.orderNo} waits for "${next.roleName}", which you do not sign for ${APPROVAL_LABEL[kind]}`);
    }

    const signer = await tx.user.findUniqueOrThrow({
      where: { id: userId }, select: { firstName: true, lastName: true, signatureUrl: true },
    });
    if (!signer.signatureUrl) {
      throw new BusinessError("SIGNATURE_MISSING", "Add your signature on your profile page before signing a B2B order");
    }
    await tx.b2BOrderAuthorizer.create({
      data: {
        orderId, userId, level: next.step, roleName: next.roleName,
        signatureUrl: signer.signatureUrl, signedName: `${signer.firstName} ${signer.lastName}`.trim(),
      },
    });
    await announceSigning(tx, orderId, userId);
    return authorizationState(tx, order);
  }, { isolationLevel: "Serializable" });
}

/**
 * Rings the bell of whoever the order now waits for: the people named for its
 * next step, or — every step signed — whoever approves B2B orders, and the
 * person who made it. Nothing for an order with no steps to sign.
 */
export async function announceSigning(db: Db, orderId: string, actorId: string) {
  const order = await db.b2BOrder.findUnique({
    where: { id: orderId }, select: { id: true, type: true, status: true, orderNo: true, createdBy: true, client: { select: { name: true } } },
  });
  const kind = order && kindOf(order.type);
  if (!order || !kind || order.status !== "pending") return;
  const state = await authorizationState(db, order);
  if (!state.requiredCount) return;
  const link = `/b2b-orders?open=${order.id}`;
  const who = order.client ? ` for ${order.client.name}` : "";
  const next = state.slots.find((slot) => !slot.signature);
  if (next) {
    await notify(db, {
      type: kind, title: `${order.orderNo} waits for your signature`, link, createdBy: actorId,
      description: `${APPROVAL_LABEL[kind]}${who}: "${next.roleName}", step ${next.step} of ${state.requiredCount}.`,
      userIds: (await stepApprovers(db, kind, next.step)).map((a) => a.id),
    });
    return;
  }
  await notify(db, {
    type: kind, title: `${order.orderNo} is signed: ready to approve`, link, createdBy: actorId,
    description: `${APPROVAL_LABEL[kind]}${who}: every step has signed.`,
    userIds: [order.createdBy, ...(await usersWithPermission(db, ["b2b.orders.approve", "b2b.orders.manage"]))],
  });
}

/**
 * The orders waiting for the caller to sign now: pending, of a type whose
 * next step they are named for, not yet signed by them.
 */
export async function pendingForSigner(db: PrismaClient, userId: string) {
  const mine = await db.moduleApprover.findMany({
    where: { userId, type: { in: ["B2B_TRANSFER", "B2B_RE_EXPORT"] }, status: "active", user: { isActive: true } },
    select: { type: true, step: true },
  });
  if (!mine.length) return { steps: [], orders: [] };
  const types = SIGNED_TYPES.filter((type) => mine.some((row) => row.type === kindOf(type)));
  const candidates = await db.b2BOrder.findMany({
    where: { status: "pending", type: { in: [...types] }, authorizations: { none: { userId } } },
    orderBy: { createdAt: "asc" },
    select: { id: true, orderNo: true, type: true, createdAt: true, client: { select: { name: true } } },
  });
  const orders = [];
  for (const order of candidates) {
    const state = await authorizationState(db, order);
    const next = state.slots.find((slot) => !slot.signature);
    if (next && mine.some((row) => row.type === kindOf(order.type) && row.step === next.step)) {
      orders.push({ ...order, signedCount: state.signedCount, requiredCount: state.requiredCount, stepName: next.roleName });
    }
  }
  return { steps: mine.map((row) => ({ type: row.type, step: row.step, name: stepName(row.type, row.step) })), orders };
}
