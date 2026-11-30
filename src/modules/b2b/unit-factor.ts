import type { Prisma } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";

type Reader = Pick<Prisma.TransactionClient, "item" | "itemUnit">;

/**
 * How many of the item's base unit (litres, for fuel) one `unitId` holds.
 *
 * Stock is kept in the base unit, so a quotation in cubic metres has to be
 * turned into litres before it can be drawn. The base unit itself is 1; any
 * other unit must be set up for the item on the Item Units page — guessing a
 * factor would draw the wrong amount of fuel.
 */
export async function unitFactor(db: Reader, itemId: string, unitId: string): Promise<number> {
  const item = await db.item.findUnique({ where: { id: itemId }, select: { name: true, baseUnitId: true } });
  if (!item) throw new NotFoundError("Item");
  if (item.baseUnitId === unitId) return 1;
  const itemUnit = await db.itemUnit.findUnique({
    where: { unitId_itemId: { unitId, itemId } }, select: { factorialValue: true, status: true },
  });
  if (!itemUnit || itemUnit.status !== "active") {
    throw new BusinessError("UNIT_NOT_SET_UP", `This unit is not set up for ${item.name}`);
  }
  return itemUnit.factorialValue;
}
