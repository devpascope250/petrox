import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { pathOf } from "../items/items-catalogue.js";

const placeSelect = {
  id: true, name: true, parentId: true, status: true,
  itemClass: { select: { name: true, itemClass: { select: { name: true } } } },
  _count: { select: { items: true } },
} as const;

/**
 * What a site sells, named by Class (Fuel, Bay) or Item (Bay › Tyres). The
 * named record covers everything under it, so the list never goes down to a
 * Category: adding a 15 inch tyre under Bay › Tyres needs no change here.
 */
export class SiteItems {
  constructor(private db: PrismaClient) {}

  /** The site's Classes and Items, plus what may be picked. */
  async of(siteId: string) {
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true, name: true } });
    if (!site) throw new NotFoundError("Site");
    const [rows, options] = await Promise.all([
      this.db.siteItem.findMany({
        where: { siteId },
        select: {
          createdAt: true,
          item: { select: placeSelect },
          user: { select: { firstName: true, lastName: true } },
        },
      }),
      // A Class, or an Item straight under one — never a Category.
      this.db.item.findMany({
        where: { status: "active", OR: [{ parentId: null }, { itemClass: { is: { parentId: null } } }] },
        select: placeSelect,
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const present = ({ itemClass, _count, ...item }: (typeof options)[number]) => ({
      ...item,
      level: item.parentId ? ("item" as const) : ("class" as const),
      path: pathOf({ name: item.name, itemClass }),
      childCount: _count.items,
    });
    return {
      site,
      items: rows
        .map((row) => ({ ...present(row.item), addedAt: row.createdAt, addedBy: row.user }))
        .sort((a, b) => a.path.join(" › ").localeCompare(b.path.join(" › "))),
      options: options.map(present),
    };
  }

  /**
   * Replaces the site's list with `itemIds`. Refused when one is a Category,
   * or sits under another on the same list — the parent already covers it.
   */
  async set(siteId: string, itemIds: string[], userId: string | undefined) {
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true } });
    if (!site) throw new NotFoundError("Site");
    const ids = [...new Set(itemIds)];
    const items = await this.db.item.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, parentId: true, itemClass: { select: { parentId: true } } },
    });
    if (items.length !== ids.length) throw new NotFoundError("Item");
    for (const item of items) {
      if (item.itemClass?.parentId) {
        throw new BusinessError("SITE_ITEM_TOO_DEEP",
          `${item.name} is a Category — choose the Class or Item above it; it covers every Category under it`);
      }
      const parent = item.parentId && items.find((other) => other.id === item.parentId);
      if (parent) {
        throw new BusinessError("SITE_ITEM_COVERED",
          `${item.name} is already covered by ${parent.name} — keep one of the two`);
      }
    }
    await this.db.$transaction(async (tx) => {
      // Rows that stay keep who added them and when.
      await tx.siteItem.deleteMany({ where: { siteId, itemId: { notIn: ids } } });
      const kept = await tx.siteItem.findMany({ where: { siteId }, select: { itemId: true } });
      const fresh = ids.filter((id) => !kept.some((row) => row.itemId === id));
      if (fresh.length) {
        await tx.siteItem.createMany({ data: fresh.map((itemId) => ({ siteId, itemId, createdBy: userId ?? null })) });
      }
    });
    return this.of(siteId);
  }
}

/**
 * Whether a site sells an item: the item, its Item or its Class is on the
 * site's list. For the sale paths to check once they enforce it.
 */
export async function siteSells(db: PrismaClient | Prisma.TransactionClient, siteId: string, itemId: string) {
  const item = await db.item.findUnique({
    where: { id: itemId },
    select: { id: true, parentId: true, itemClass: { select: { parentId: true } } },
  });
  if (!item) return false;
  const chain = [item.id, item.parentId, item.itemClass?.parentId].filter((id): id is string => Boolean(id));
  return (await db.siteItem.count({ where: { siteId, itemId: { in: chain } } })) > 0;
}
