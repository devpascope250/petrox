import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError, forbidden } from "../../utils/errors.js";
import { APPROVAL_LABEL, signsStep, stepCount, stepName } from "../approvals/approvals.js";

type Db = PrismaClient | Prisma.TransactionClient;
const TYPE = "LOADING_ORDER" as const;

/**
 * Signing loading orders.
 *
 * Its steps (how many, and their names) are set on the Approvals page, and so
 * are the people who sign each step. Steps are signed in order, one signature
 * a step, never two steps by the same person: each signature is a different
 * name on the document. Once every step has signed, the order is authorized
 * and may be loaded.
 *
 * The signature is copied from the signer's profile as it is given, with the
 * name and the step's name then, so a document printed later is the one signed.
 */
export class AuthorizerRepository {
  constructor(private db: PrismaClient) {}

  /** The orders waiting for the caller now: the next step to sign is one they sign. */
  async pendingFor(userId: string) {
    const mine = await this.db.moduleApprover.findMany({
      where: { userId, type: TYPE, status: "active", user: { isActive: true } }, select: { step: true },
    });
    const steps = mine.map((row) => row.step).filter((step) => step <= stepCount(TYPE));
    if (!steps.length) return { steps: [], orders: [] };
    const candidates = await this.db.loadingOrder.findMany({
      where: { status: "pending", authorizationStatus: "pending", authorizers: { none: { userId } } },
      orderBy: { createdAt: "asc" },
      include: {
        loadedOrders: { include: { order: {
          include: { site: true, centralStock: { include: { item: true, deport: true } } },
        } } },
        dVehicle: { include: { driver: true, vechile: true } },
        authorizers: { include: { user: { select: { id: true, firstName: true, lastName: true } } } },
      },
    });
    const required = stepCount(TYPE);
    const orders = candidates
      .filter((loadingOrder) => steps.includes(loadingOrder.authorizers.length + 1))
      .map((loadingOrder) => ({
        ...loadingOrder,
        totalQuantity: Number(loadingOrder.totalQuantity),
        approvalProgress: {
          approved: loadingOrder.authorizers.length,
          required,
          currentStep: loadingOrder.authorizers.length + 1,
          stepName: stepName(TYPE, loadingOrder.authorizers.length + 1),
        },
        dVehicle: { ...loadingOrder.dVehicle,
          vechile: { ...loadingOrder.dVehicle.vechile,
            tankCapacity: Number(loadingOrder.dVehicle.vechile.tankCapacity) } },
        loadedOrders: loadingOrder.loadedOrders.map((loadedOrder) => ({
          ...loadedOrder,
          quantity: Number(loadedOrder.quantity),
          order: { ...loadedOrder.order, quantity: Number(loadedOrder.order.quantity),
            unitPrice: Number(loadedOrder.order.unitPrice),
            totalPrice: Number(loadedOrder.order.totalPrice),
            centralStock: { ...loadedOrder.order.centralStock,
              quantity: Number(loadedOrder.order.centralStock.quantityAt20C) } },
        })),
      }));
    return { steps: steps.map((step) => ({ step, name: stepName(TYPE, step) })), orders };
  }

  approveLoadingOrder(loadingOrderId: string, userId: string) {
    return this.db.$transaction(async (tx) => {
      const loadingOrder = await tx.loadingOrder.findUnique({
        where: { id: loadingOrderId },
        include: { authorizers: true },
      });
      if (!loadingOrder) throw new NotFoundError("Loading order");
      if (loadingOrder.status !== "pending" || loadingOrder.authorizationStatus !== "pending") {
        throw new BusinessError("400", "Loading order is not pending authorization");
      }
      if (loadingOrder.authorizers.some((approval) => approval.userId === userId)) {
        throw new BusinessError("400", "You have already authorized this loading order");
      }
      const required = stepCount(TYPE);
      const step = loadingOrder.authorizers.length + 1;
      if (step > required) throw new BusinessError("400", "Every step has already signed this loading order");
      if (!(await signsStep(tx, userId, TYPE, step))) {
        throw forbidden(`It waits for "${stepName(TYPE, step)}", which you do not sign for ${APPROVAL_LABEL[TYPE]}`);
      }
      /*
       * The signature is copied onto the approval, with the name it was given
       * under. A document already signed must not change because someone later
       * replaced their signature image — and without one there is nothing to
       * stamp on the document, so approving is refused rather than producing a
       * document with a blank where a signature belongs.
       */
      const signer = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { firstName: true, lastName: true, signatureUrl: true },
      });
      if (!signer.signatureUrl) {
        throw new BusinessError(
          "SIGNATURE_MISSING",
          "Add your signature to your profile before authorizing a loading order",
        );
      }
      const approval = await tx.loadingOrderAuthorizer.create({
        data: {
          loadingOrderId,
          userId,
          step,
          stepName: stepName(TYPE, step),
          signatureUrl: signer.signatureUrl,
          signedName: `${signer.firstName} ${signer.lastName}`.trim(),
        },
        include: { user: { select: { id: true, firstName: true, lastName: true } } },
      });
      const updated = await tx.loadingOrder.update({
        where: { id: loadingOrderId },
        data: { authoriserCount: required, ...(step >= required ? { authorizationStatus: "approved" as const } : {}) },
      });
      return { approval, authorizationStatus: updated.authorizationStatus,
        approvalProgress: { approved: step, required } };
    }, { isolationLevel: "Serializable" });
  }
}

/** Refuses a new loading order while some step has nobody to sign it. */
export async function assertLoadingOrderSigners(db: Db) {
  const required = stepCount(TYPE);
  for (let step = 1; step <= required; step++) {
    const named = await db.moduleApprover.count({ where: { type: TYPE, step, status: "active", user: { isActive: true } } });
    if (!named) {
      throw new BusinessError("400", `Name who signs "${stepName(TYPE, step)}" for loading orders on the Approvals page first`);
    }
  }
  return required;
}
