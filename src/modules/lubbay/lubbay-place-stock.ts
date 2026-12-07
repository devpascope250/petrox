import type { Prisma } from "../../../prisma/generated/prisma/client.js";
import { D, fefo, minOf, type Db } from "./lubbay-shared.js";

/**
 * Stock at one place — central (`siteId` null) or a LubBay site — batch by
 * batch, in each batch's own unit. Central holds `LubBayBatch.onHand`; a site
 * holds its `LubBaySiteStock` rows. These helpers are the only way counts and
 * sales move stock, so both places are handled alike.
 */
export type Place = { siteId: string | null };

export type Held = { batchId: string; itemId: string; itemUnitId: string; quantity: Prisma.Decimal; expirationDate: Date | null; createdAt: Date; unitCost: Prisma.Decimal | null; reference: string; lotNumber: string | null };

/** What the place holds of these units, batch by batch, soonest expiry first. */
export async function heldAt(db: Db, place: Place, where: { itemUnitIds?: string[]; itemIds?: string[] }, { includeEmpty = false } = {}): Promise<Held[]> {
  const batchWhere: Prisma.LubBayBatchWhereInput = {
    ...(where.itemUnitIds ? { itemUnitId: { in: where.itemUnitIds } } : {}),
    ...(where.itemIds ? { itemId: { in: where.itemIds } } : {}),
  };
  const batchSelect = { id: true, itemId: true, itemUnitId: true, expirationDate: true, createdAt: true, unitCost: true, reference: true, lotNumber: true } as const;
  if (!place.siteId) {
    const rows = await db.lubBayBatch.findMany({ where: { ...batchWhere, ...(includeEmpty ? {} : { onHand: { gt: 0 } }) }, select: { ...batchSelect, onHand: true } });
    return fefo(rows.map(({ id, onHand, ...b }) => ({ ...b, batchId: id, quantity: onHand })));
  }
  const rows = await db.lubBaySiteStock.findMany({
    where: { siteId: place.siteId, batch: batchWhere, ...(includeEmpty ? {} : { quantity: { gt: 0 } }) },
    select: { quantity: true, batch: { select: batchSelect } },
  });
  return fefo(rows.map(({ quantity, batch: { id, ...b } }) => ({ ...b, batchId: id, quantity })));
}

/** Per unit: what the place holds in total. */
export async function totalsAt(db: Db, place: Place, itemUnitIds?: string[]) {
  const held = await heldAt(db, place, { itemUnitIds });
  const totals = new Map<string, Prisma.Decimal>();
  for (const row of held) totals.set(row.itemUnitId, (totals.get(row.itemUnitId) ?? D(0)).add(row.quantity));
  return totals;
}

/**
 * Takes `quantity` off one batch at the place, only if it is still there —
 * conditional, so two documents at once can never drive it below zero.
 * Returns whether it was taken.
 */
export async function takeFrom(tx: Db, place: Place, batchId: string, quantity: Prisma.Decimal) {
  const done = place.siteId
    ? await tx.lubBaySiteStock.updateMany({ where: { siteId: place.siteId, batchId, quantity: { gte: quantity } }, data: { quantity: { decrement: quantity } } })
    : await tx.lubBayBatch.updateMany({ where: { id: batchId, onHand: { gte: quantity } }, data: { onHand: { decrement: quantity } } });
  return done.count > 0;
}

/** Puts `quantity` on one batch at the place. */
export async function putOn(tx: Db, place: Place, batch: { id: string; itemId: string }, quantity: Prisma.Decimal) {
  if (place.siteId) {
    await tx.lubBaySiteStock.upsert({
      where: { siteId_batchId: { siteId: place.siteId, batchId: batch.id } },
      create: { siteId: place.siteId, batchId: batch.id, itemId: batch.itemId, quantity },
      update: { quantity: { increment: quantity } },
    });
  } else {
    await tx.lubBayBatch.update({ where: { id: batch.id }, data: { onHand: { increment: quantity } } });
  }
}

/** Takes `quantity` of one unit off the place, soonest expiry first. Returns the picks and what could not be found. */
export async function takeUnit(tx: Db, place: Place, itemUnitId: string, quantity: Prisma.Decimal) {
  const picks: Array<{ batchId: string; itemId: string; quantity: Prisma.Decimal }> = [];
  let left = quantity;
  for (const row of await heldAt(tx, place, { itemUnitIds: [itemUnitId] })) {
    if (left.lessThanOrEqualTo(0)) break;
    const take = minOf(left, row.quantity);
    if (!(await takeFrom(tx, place, row.batchId, take))) continue;
    picks.push({ batchId: row.batchId, itemId: row.itemId, quantity: take });
    left = left.sub(take);
  }
  return { picks, left };
}

export function levelOf(place: Place) {
  return place.siteId ? ({ level: "site" as const, siteId: place.siteId }) : ({ level: "central" as const, siteId: null });
}
