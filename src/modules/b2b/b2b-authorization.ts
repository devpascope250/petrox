import type { B2BOrderType, Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Signing B2B orders.
 *
 * Authorizers are set up on the Authorizers page as `B2B_ORDER`, each a role
 * at a level that signs TRANSFER, RE-EXPORT or both. An order of a type is
 * signed by every active authorizer for that type, lowest level first; once
 * the last has signed, it may be approved and its stock drawn. A type with no
 * authorizers set up needs no signature.
 *
 * Only TRANSFER and RE-EXPORT are signed. LEND and REPAY keep the single
 * approve step.
 *
 * Each signature is copied from the signer's profile as it is given, with
 * their name, role and level, so a document printed later is the one signed.
 */

export const SIGNED_TYPES = ["transfer", "reExport"] as const;
const isSigned = (type: B2BOrderType) => (SIGNED_TYPES as readonly string[]).includes(type);

const appliesTo = (type: B2BOrderType): Prisma.AuthorizersWhereInput =>
  type === "transfer" ? { forTransfer: true } : { forReExport: true };

/** The active authorizers an order of this type must be signed by, lowest level first. */
export function requiredAuthorizers(db: Db, type: B2BOrderType) {
  if (!isSigned(type)) return Promise.resolve([]);
  return db.authorizers.findMany({
    where: { type: "B2B_ORDER", status: "active", ...appliesTo(type) },
    orderBy: [{ levels: "asc" }, { createdAt: "asc" }],
    select: { id: true, levels: true, role: { select: { id: true, name: true } } },
  });
}

/**
 * Where an order stands: each required level, and the signature against it
 * if given. A signature from an authorizer since retired is still shown — it
 * was given — but no longer counts towards what is required.
 */
export async function authorizationState(db: Db, order: { id: string; type: B2BOrderType }) {
  const [required, signatures] = await Promise.all([
    requiredAuthorizers(db, order.type),
    db.b2BOrderAuthorizer.findMany({
      where: { orderId: order.id },
      orderBy: [{ level: "asc" }, { createdAt: "asc" }],
      select: {
        id: true, authorizerId: true, level: true, roleName: true, signedName: true,
        signatureUrl: true, createdAt: true,
      },
    }),
  ]);
  const byAuthorizer = new Map(signatures.map((signature) => [signature.authorizerId, signature]));
  const slots = required.map((authorizer) => ({
    authorizerId: authorizer.id,
    level: authorizer.levels,
    roleName: authorizer.role.name,
    signature: byAuthorizer.get(authorizer.id) ?? null,
  }));
  return {
    signed: isSigned(order.type),
    slots,
    /** Signatures that no longer have a slot (their authorizer was retired). */
    others: signatures.filter((signature) => !required.some((authorizer) => authorizer.id === signature.authorizerId)),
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
      `${next.roleName} (level ${next.level}) has not signed yet`);
  }
}

/** The configuration a role signs B2B orders under, if any. */
function configurationFor(db: Db, roleId: string) {
  return db.authorizers.findUnique({
    where: { type_roleId: { type: "B2B_ORDER", roleId } },
    select: { id: true, levels: true, status: true, forTransfer: true, forReExport: true, role: { select: { name: true } } },
  });
}

/**
 * Signs an order as the actor's role. Refused when the role does not sign this
 * type, has already signed, or a lower level has not signed yet — and when the
 * actor has no signature on their profile, since there would be nothing to put
 * on the document.
 */
export function signOrder(db: PrismaClient, orderId: string, roleId: string, userId: string) {
  return db.$transaction(async (tx) => {
    const configuration = await configurationFor(tx, roleId);
    if (!configuration || configuration.status !== "active") {
      throw forbidden("Your role is not set up to sign B2B orders");
    }
    const order = await tx.b2BOrder.findUnique({
      where: { id: orderId }, select: { id: true, type: true, status: true, orderNo: true },
    });
    if (!order) throw new NotFoundError("B2B order");
    if (!isSigned(order.type)) throw new BusinessError("NOT_SIGNED", "Only Transfer and Re-Export orders are signed");
    if (order.status !== "pending") throw new BusinessError("B2B_ORDER_DECIDED", `This order is already ${order.status}`);
    const signsThis = order.type === "transfer" ? configuration.forTransfer : configuration.forReExport;
    if (!signsThis) throw forbidden(`${configuration.role.name} does not sign ${order.type === "transfer" ? "Transfer" : "Re-Export"} orders`);

    const state = await authorizationState(tx, order);
    if (state.slots.some((slot) => slot.authorizerId === configuration.id && slot.signature)) {
      throw new BusinessError("ALREADY_SIGNED", `${configuration.role.name} has already signed ${order.orderNo}`);
    }
    if (await tx.b2BOrderAuthorizer.findUnique({ where: { orderId_userId: { orderId, userId } } })) {
      throw new BusinessError("ALREADY_SIGNED", `You have already signed ${order.orderNo}`);
    }
    const waiting = state.slots.filter((slot) => slot.level < configuration.levels && !slot.signature);
    if (waiting.length) {
      throw new BusinessError("LOWER_LEVEL_FIRST",
        `${waiting.map((slot) => slot.roleName).join(", ")} must sign ${order.orderNo} first`);
    }

    const signer = await tx.user.findUniqueOrThrow({
      where: { id: userId }, select: { firstName: true, lastName: true, signatureUrl: true },
    });
    if (!signer.signatureUrl) {
      throw new BusinessError("SIGNATURE_MISSING", "Add your signature on your profile page before signing a B2B order");
    }
    await tx.b2BOrderAuthorizer.create({
      data: {
        orderId, userId, authorizerId: configuration.id,
        level: configuration.levels, roleName: configuration.role.name,
        signatureUrl: signer.signatureUrl, signedName: `${signer.firstName} ${signer.lastName}`.trim(),
      },
    });
    return authorizationState(tx, order);
  }, { isolationLevel: "Serializable" });
}

/**
 * The orders waiting for the actor's role to sign now: pending, of a type the
 * role signs, not yet signed by it or by the actor, with every lower level
 * already signed.
 */
export async function pendingForSigner(db: PrismaClient, roleId: string, userId: string) {
  const configuration = await configurationFor(db, roleId);
  if (!configuration || configuration.status !== "active") return { configuration: null, orders: [] };
  const types = [
    ...(configuration.forTransfer ? ["transfer" as const] : []),
    ...(configuration.forReExport ? ["reExport" as const] : []),
  ];
  const candidates = await db.b2BOrder.findMany({
    where: {
      status: "pending", type: { in: types },
      authorizations: { none: { OR: [{ userId }, { authorizerId: configuration.id }] } },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, orderNo: true, type: true, createdAt: true, client: { select: { name: true } } },
  });
  const orders = [];
  for (const order of candidates) {
    const state = await authorizationState(db, order);
    const lowerDone = state.slots.every((slot) => slot.level >= configuration.levels || slot.signature);
    if (lowerDone) orders.push({ ...order, signedCount: state.signedCount, requiredCount: state.requiredCount });
  }
  return { configuration, orders };
}
