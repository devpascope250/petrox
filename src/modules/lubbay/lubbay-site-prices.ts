import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { tradedUnder } from "../items/items-catalogue.js";
import { itemRef, presentItem, userName, type Db } from "./lubbay-shared.js";
import type { SitePriceListQuery } from "./lubbay.schema.js";

/**
 * The price a site sells each of these units at. Every site shares the U/S.Price
 * set on Order Pricing (`default`); a site differs only where it has its own
 * Site Pricing price (`site`). The company Item Price is the last resort
 * (`company`); absent when none is set. What a bay sale will be priced at.
 */
export async function sellingPricesOf(db: Db, siteId: string, itemUnitIds: string[]) {
  const ids = [...new Set(itemUnitIds)];
  const [own, shared, company] = await Promise.all([
    db.siteItemPrice.findMany({ where: { siteId, itemUnitId: { in: ids }, status: "active" }, select: { itemUnitId: true, price: true } }),
    db.lubBayOrderPrice.findMany({ where: { itemUnitId: { in: ids }, status: "active", sellingPrice: { not: null } }, orderBy: { createdAt: "asc" }, select: { itemUnitId: true, sellingPrice: true } }),
    db.itemPrice.findMany({ where: { itemUnitId: { in: ids }, status: "active" }, orderBy: { createdAt: "asc" }, select: { itemUnitId: true, price: true } }),
  ]);
  const prices = new Map<string, { price: Prisma.Decimal; from: "site" | "default" | "company" }>();
  for (const row of company) prices.set(row.itemUnitId, { price: row.price, from: "company" });
  for (const row of shared) prices.set(row.itemUnitId, { price: row.sellingPrice!, from: "default" });
  for (const row of own) prices.set(row.itemUnitId, { price: row.price, from: "site" });
  return prices;
}

/**
 * The price each of these units is bought at (P.Price): the shared Order Pricing
 * price, unless the site has its own. Central (no site) always has the shared one.
 */
export async function purchasePricesOf(db: Db, siteId: string | null, itemUnitIds: string[]) {
  const ids = [...new Set(itemUnitIds)];
  const [shared, own] = await Promise.all([
    db.lubBayOrderPrice.findMany({ where: { itemUnitId: { in: ids }, status: "active" }, orderBy: { createdAt: "asc" }, select: { itemUnitId: true, price: true } }),
    siteId
      ? db.siteItemPrice.findMany({ where: { siteId, itemUnitId: { in: ids }, status: "active", purchasePrice: { not: null } }, select: { itemUnitId: true, purchasePrice: true } })
      : Promise.resolve([]),
  ]);
  const prices = new Map<string, number>();
  for (const row of shared) prices.set(row.itemUnitId, Number(row.price));
  for (const row of own) prices.set(row.itemUnitId, Number(row.purchasePrice));
  return prices;
}

const priceRow = { select: { id: true, price: true, purchasePrice: true, status: true, createdAt: true, creator: userName } } as const;
const present = (row: Prisma.SiteItemPriceGetPayload<typeof priceRow>) => ({
  ...row, price: Number(row.price), purchasePrice: row.purchasePrice === null ? null : Number(row.purchasePrice),
});

/** Bay products: sold by the unit, never from a tank — fuel keeps one company price. */
const bayItem: Prisma.ItemWhereInput = { status: "active", parentId: { not: null }, items: { none: {} }, cuves: { none: {} } };

/**
 * Site Pricing: what one site sells an item unit for when it is not the
 * company's Item Price. A new price takes over from the one in force, which
 * stays on record switched off; removing it switches it off too, and the site
 * goes back to the Item Price. Nothing is deleted.
 */
export class LubBaySitePrices {
  constructor(private db: PrismaClient) {}

  /** The sites a price can be set for. */
  sites() {
    return this.db.tblSite.findMany({ where: { status: "active" }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  }

  /** Every unit of every bay product, with the company price and this site's own. */
  async list(query: SitePriceListQuery) {
    await this.site(query.siteId);
    const own = { siteId: query.siteId, status: "active" as const };
    const where: Prisma.ItemUnitWhereInput = {
      status: "active",
      item: {
        AND: [
          bayItem,
          tradedUnder(query),
          ...(query.search ? [{ OR: [{ name: { contains: query.search } }, { itemCode: { contains: query.search } }] }] : []),
        ],
      },
      ...(query.priced === "yes" ? { siteItemPrices: { some: own } } : {}),
      ...(query.priced === "no" ? { siteItemPrices: { none: own } } : {}),
    };
    const [rows, total] = await this.db.$transaction([
      this.db.itemUnit.findMany({
        ...paginationArgs(query),
        where,
        orderBy: sortedBy("ItemUnit", query, [{ item: { name: "asc" } }, { factorialValue: "asc" }]),
        select: {
          id: true, factorialValue: true, unit: { select: { id: true, code: true, name: true } }, item: itemRef,
          itemPrices: { where: { status: "active" }, orderBy: { createdAt: "desc" }, take: 1, select: { price: true } },
          lubBayOrderPrices: { where: { status: "active" }, orderBy: { createdAt: "desc" }, take: 1, select: { price: true, sellingPrice: true } },
          siteItemPrices: { where: own, take: 1, ...priceRow },
        },
      }),
      this.db.itemUnit.count({ where }),
    ]);
    return paginatedData(
      rows.map(({ item, itemPrices, lubBayOrderPrices, siteItemPrices, ...unit }) => {
        // The shared prices every site has until it is given its own: Order Pricing, else the Item Price.
        const order = lubBayOrderPrices[0];
        const companyPrice = order?.sellingPrice != null ? Number(order.sellingPrice) : itemPrices[0] ? Number(itemPrices[0].price) : null;
        const sharedPurchase = order ? Number(order.price) : null;
        const current = siteItemPrices[0] ? present(siteItemPrices[0]) : null;
        return {
          ...unit, item: presentItem(item), companyPrice, sharedPurchase, current,
          sellsAt: current?.price ?? companyPrice, buysAt: current?.purchasePrice ?? sharedPurchase,
        };
      }),
      total,
      query,
    );
  }

  /** Sets this site's price for one unit; the old one stays, switched off. */
  async set(siteId: string, itemUnitId: string, price: number, userId: string, purchasePrice: number | null = null) {
    await this.site(siteId);
    const unit = await this.db.itemUnit.findUnique({
      where: { id: itemUnitId },
      select: {
        status: true, unit: { select: { code: true } },
        item: { select: { name: true, status: true, parentId: true, _count: { select: { items: true, cuves: true } } } },
      },
    });
    if (!unit) throw new NotFoundError("Item unit");
    if (!unit.item.parentId || unit.item._count.items > 0) {
      throw new BusinessError("LUBBAY_ITEM_NOT_TRADED", `${unit.item.name} groups other items — price the one that is sold`);
    }
    if (unit.item._count.cuves > 0) {
      throw new BusinessError("SITE_PRICE_FUEL", `${unit.item.name} is sold from a tank — fuel keeps the company Item Price`);
    }
    if (unit.status !== "active" || unit.item.status !== "active") {
      throw new BusinessError("LUBBAY_INACTIVE", `${unit.item.name} per ${unit.unit.code} is switched off`);
    }
    return this.db.$transaction(async (tx) => {
      await tx.siteItemPrice.updateMany({ where: { siteId, itemUnitId, status: "active" }, data: { status: "inactive" } });
      return present(await tx.siteItemPrice.create({ data: { siteId, itemUnitId, price, purchasePrice, createdBy: userId }, ...priceRow }));
    });
  }

  /** Back to the company Item Price: the site's price is switched off, kept on record. */
  async clear(siteId: string, itemUnitId: string) {
    const { count } = await this.db.siteItemPrice.updateMany({ where: { siteId, itemUnitId, status: "active" }, data: { status: "inactive" } });
    if (!count) throw new BusinessError("SITE_PRICE_NOT_SET", "This site already sells it at the Item Price");
    return { cleared: count };
  }

  /** Every price this site has had for this unit, newest first. */
  async history(siteId: string, itemUnitId: string) {
    const rows = await this.db.siteItemPrice.findMany({ where: { siteId, itemUnitId }, orderBy: { createdAt: "desc" }, ...priceRow });
    return rows.map(present);
  }

  private async site(siteId: string) {
    const site = await this.db.tblSite.findUnique({ where: { id: siteId }, select: { id: true } });
    if (!site) throw new NotFoundError("Site");
  }
}
