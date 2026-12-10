import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { itemRef, presentItem } from "./lubbay-shared.js";

/**
 * The choices the P.O, opening stock and transfer forms offer. What central
 * holds is given per pack: held in the base measure, shown in packs too. The stock itself is read on Stock status (lubbay-stock-status.ts).
 */
export class LubBayStock {
  constructor(private db: PrismaClient) {}

  /** What the receipt and transfer forms may pick: stocked items with their units, and what central holds. */
  async options() {
    const [items, held, sites, suppliers] = await Promise.all([
      this.db.item.findMany({
        where: { status: "active", parentId: { not: null }, items: { none: {} } },
        select: {
          ...itemRef.select,
          parentId: true,
          // Where it sits, so a form can filter by Class › Item like the Items page.
          itemClass: { select: { name: true, parentId: true, itemClass: { select: { name: true } } } },
          itemUnits: {
            where: { status: "active" }, orderBy: { factorialValue: "asc" },
            select: {
              id: true, factorialValue: true, unit: { select: { id: true, code: true, name: true } },
              lubBayOrderPrices: { where: { status: "active" }, take: 1, select: { price: true } },
            },
          },
        },
        orderBy: { name: "asc" },
      }),
      this.db.lubBayBatch.groupBy({ by: ["itemUnitId"], where: { onHand: { gt: 0 } }, _sum: { onHand: true } }),
      this.db.tblSite.findMany({ where: { status: "active" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      this.db.supplier.findMany({ where: { status: "active" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    // Per pack, in the base measure: 120 on 12X1L is 10 cartons.
    const onHand = new Map(held.map((row) => [row.itemUnitId, Number(row._sum.onHand ?? 0)]));
    return {
      items: items
        .filter((item) => item.itemUnits.length > 0)
        .map(({ itemUnits, parentId, ...item }) => ({
          ...presentItem(item),
          /** The Class it is under, and the Item filter it answers to (itself when directly under a Class). */
          classId: item.itemClass?.parentId ?? parentId!,
          groupId: item.itemClass?.parentId ? parentId! : item.id,
          // `orderPrice`: the Order Pricing U.P in force, which a P.O line copies.
          // `centralOnHand`: what central holds on that pack, in packs (what a transfer line is typed in);
          // `centralOnHandBase`: the same in the base measure, as it is held.
          units: itemUnits.map(({ lubBayOrderPrices, ...unit }) => ({
            ...unit, orderPrice: lubBayOrderPrices[0] ? Number(lubBayOrderPrices[0].price) : null,
            centralOnHand: Math.round(((onHand.get(unit.id) ?? 0) / (unit.factorialValue || 1)) * 100) / 100,
            centralOnHandBase: onHand.get(unit.id) ?? 0,
          })),
        })),
      sites,
      suppliers,
    };
  }
}
