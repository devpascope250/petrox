import { RIG_SNAPSHOT_SELECT, overlayRig } from "../../shared/trips/rig-snapshot.js";
import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { emailService } from "../../utils/emailService.js";
import { stepApprovers, stepCount, stepName } from "../approvals/approvals.js";
import { notify } from "../notices/notices.js";

const TYPE = "LOADING_ORDER" as const;

/**
 * Who should be told that a loading order is waiting: the people named on the
 * Approvals page for the step it waits for now — never all the steps at once,
 * since a later step cannot sign before it. Each gets a notice under the bell;
 * those who asked for emails (the Approvals page switch) get one too.
 *
 * Called when the order is raised and after each signature. Returns the
 * addresses written to, which the caller logs.
 */
export async function notifyLoadingOrderAuthorizers(
  db: PrismaClient,
  loadingOrderId: string,
  signedBy?: string,
) {
  const order = await db.loadingOrder.findUnique({
    where: { id: loadingOrderId },
    select: {
      id: true,
      totalQuantity: true,
      authorizationStatus: true,
      status: true,
      authorizers: { select: { id: true } },
      ...RIG_SNAPSHOT_SELECT, dVehicle: {
        select: {
          driver: { select: { names: true } },
          vechile: { select: { platNumber: true } },
        },
      },
    },
  });
  // Each trip as it was raised, not today's truck — see rig-snapshot.ts.
  overlayRig(order);
  if (!order || order.status !== "pending" || order.authorizationStatus === "approved") return [];
  const required = stepCount(TYPE);
  const step = order.authorizers.length + 1;
  if (step > required) return [];

  const approvers = await stepApprovers(db, TYPE, step);
  const orderNumber = order.id.slice(0, 8).toUpperCase();
  await notify(db, {
    type: TYPE, title: `Loading order ${orderNumber} waits for you`,
    description: `${stepName(TYPE, step)}: ${order.dVehicle.driver.names} (${order.dVehicle.vechile.platNumber})`,
    link: "/stock-out-orders?tab=loading", createdBy: signedBy ?? null, userIds: approvers.map((a) => a.id),
  });
  const people = approvers.filter((a) => a.receiveEmail && a.email && a.id !== signedBy);
  if (people.length === 0) return [];

  const facts = {
    orderNumber: order.id.slice(0, 8).toUpperCase(),
    totalQuantity: Number(order.totalQuantity).toLocaleString("en-US"),
    driver: order.dVehicle.driver.names,
    plate: order.dVehicle.vechile.platNumber,
    authorizationLine: `${order.authorizers.length} of ${required} steps signed — ${stepName(TYPE, step)} is next`,
  };

  const sent: string[] = [];
  for (const person of people) {
    try {
      await emailService.sendLoadingOrderEmail(person.email, person.firstName, facts, {
        subject: `Loading order ${facts.orderNumber} needs your authorization`,
        heading: "A loading order needs your authorization",
        intro:
          `A loading order has been raised for ${facts.driver} (${facts.plate}) and is waiting for ` +
          `you to sign "${stepName(TYPE, step)}". It cannot be loaded until every ` +
          "step has signed.",
        actionPath: "/stock-out-orders?tab=loading",
        actionLabel: "Review the loading order",
      });
      sent.push(person.email);
    } catch (error) {
      // One address failing must not stop the others, and must never fail the
      // loading order that was already created.
      console.error(`Could not email ${person.email} about loading order ${facts.orderNumber}:`, error);
    }
  }
  return sent;
}
