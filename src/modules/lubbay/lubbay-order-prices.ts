import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { tradedUnder } from "../items/items-catalogue.js";
import { itemRef, presentItem, userName, type Db } from "./lubbay-shared.js";
import type { OrderPriceListQuery } from "./lubbay.schema.js";

/** The Order Pricing price in force for each of these units. */
export async function orderPricesOf(db: Db, itemUnitIds: string[]) {
  const rows = await db.lubBayOrderPrice.findMany({
    where: { itemUnitId: { in: [...new Set(itemUnitIds)] }, status: "active" },
    select: { itemUnitId: true, price: true },
  });
  return new Map(rows.map((row) => [row.itemUnitId, row.price]));
}

const priceRow = { select: { id: true, price: true, sellingPrice: true, status: true, createdAt: true, creator: userName } } as const;
const present = (row: Prisma.LubBayOrderPriceGetPayload<typeof priceRow>) => ({
  ...row, price: Number(row.price), sellingPrice: row.sellingPrice === null ? null : Number(row.sellingPrice),
});

/** The unit selling price (U/S.Price) set on Order Pricing for each of these units. */
export async function orderSellingPricesOf(db: Db, itemUnitIds: string[]) {
  const rows = await db.lubBayOrderPrice.findMany({
    where: { itemUnitId: { in: [...new Set(itemUnitIds)] }, status: "active", sellingPrice: { not: null } },
    select: { itemUnitId: true, sellingPrice: true },
  });
  return new Map(rows.map((row) => [row.itemUnitId, Number(row.sellingPrice)]));
}

/**
 * Order Pricing: what central pays per item unit when it orders — the U.P a
 * P.O line copies. A new price takes over from the one in force, which stays
 * on record switched off; nothing is deleted, and no order is rewritten.
 */
export class LubBayOrderPrices {
  constructor(private db: PrismaClient) {}

  /** Every unit of every stocked item, with its price in force (or none yet). */
  async list(query: OrderPriceListQuery) {
    const where: Prisma.ItemUnitWhereInput = {
      status: "active",
      item: {
        AND: [
          { status: "active" },
          tradedUnder(query),
          ...(query.search ? [{ OR: [{ name: { contains: query.search } }, { itemCode: { contains: query.search } }] }] : []),
        ],
      },
      ...(query.priced === "yes" ? { lubBayOrderPrices: { some: { status: "active" } } } : {}),
      ...(query.priced === "no" ? { lubBayOrderPrices: { none: { status: "active" } } } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.itemUnit.findMany({
        ...paginationArgs(query),
        where,
        // By parent first, so the page can show them grouped under their Item.
        orderBy: sortedBy("ItemUnit", query, [{ item: { itemClass: { name: "asc" } } }, { item: { name: "asc" } }, { factorialValue: "asc" }]),
        select: {
          id: true, factorialValue: true, unit: { select: { id: true, code: true, name: true } }, item: itemRef,
          lubBayOrderPrices: { where: { status: "active" }, take: 1, ...priceRow },
        },
      }),
      this.db.itemUnit.count({ where }),
    ]);
    return paginatedData(
      rows.map(({ item, lubBayOrderPrices, ...unit }) => ({
        ...unit,
        item: presentItem(item),
        current: lubBayOrderPrices[0] ? present(lubBayOrderPrices[0]) : null,
      })),
      total,
      query,
    );
  }

  /** Sets the price in force for one unit; the old one stays, switched off. */
  async set(itemUnitId: string, price: number, userId: string, sellingPrice?: number | null) {
    const unit = await this.db.itemUnit.findUnique({
      where: { id: itemUnitId },
      select: { status: true, unit: { select: { code: true } }, item: { select: { name: true, parentId: true, _count: { select: { items: true } } } } },
    });
    if (!unit) throw new NotFoundError("Item unit");
    if (!unit.item.parentId || unit.item._count.items > 0) {
      throw new BusinessError("LUBBAY_ITEM_NOT_TRADED", `${unit.item.name} groups other items — price the one that is stocked`);
    }
    if (unit.status !== "active") throw new BusinessError("LUBBAY_INACTIVE", `${unit.item.name} per ${unit.unit.code} is switched off`);
    return this.db.$transaction(async (tx) => {
      // Not given, the selling price in force carries over with the new purchase price.
      const kept = sellingPrice === undefined
        ? (await tx.lubBayOrderPrice.findFirst({ where: { itemUnitId, status: "active" }, orderBy: { createdAt: "desc" }, select: { sellingPrice: true } }))?.sellingPrice ?? null
        : sellingPrice;
      await tx.lubBayOrderPrice.updateMany({ where: { itemUnitId, status: "active" }, data: { status: "inactive" } });
      return present(await tx.lubBayOrderPrice.create({ data: { itemUnitId, price, sellingPrice: kept, createdBy: userId }, ...priceRow }));
    });
  }

  /** Every price this unit has had, newest first. */
  async history(itemUnitId: string) {
    const rows = await this.db.lubBayOrderPrice.findMany({ where: { itemUnitId }, orderBy: { createdAt: "desc" }, ...priceRow });
    return rows.map(present);
  }
}
