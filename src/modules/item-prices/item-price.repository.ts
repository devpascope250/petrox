import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { itemPlaceSelect, pathOf, tradedUnder } from "../items/items-catalogue.js";
import type { ItemCatalogueQuery } from "../items/items.schema.js";
import type { CreateItemPrice, UpdateItemPrice } from "./item-price.schema.js";

const unitSelect = { select: { id: true, name: true, code: true } } as const;

const priceSelect = {
  id: true, itemUnitId: true, price: true, status: true, createdAt: true,
  itemUnit: {
    select: {
      id: true, factorialValue: true,
      item: { select: { id: true, name: true, baseUnit: unitSelect, ...itemPlaceSelect } },
      unit: unitSelect,
    },
  },
  user: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.ItemPriceSelect;

function present({ itemUnit: { item: { itemClass, ...item }, ...itemUnit }, ...row }: Prisma.ItemPriceGetPayload<{ select: typeof priceSelect }>) {
  return {
    ...row,
    itemUnit: { ...itemUnit, item: { ...item, path: pathOf({ name: item.name, itemClass }) } },
    price: Number(row.price),
  };
}

type Tx = Prisma.TransactionClient;

/**
 * Prices are never deleted: a price that no longer applies is switched off, so
 * the list doubles as the price history. An item unit has at most one active
 * price at a time — that is the one a sale is priced at.
 */
export class ItemPriceRepository {
  constructor(private db: PrismaClient) {}

  async list() {
    const rows = await this.db.itemPrice.findMany({
      select: priceSelect,
      // Active first, then newest: the price in force sits above its history.
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    });
    return rows.map(present);
  }

  /** The Item prices page: one page, under the chosen Class or Item. */
  async page(query: ItemCatalogueQuery) {
    const and: Prisma.ItemPriceWhereInput[] = [];
    and.push({ itemUnit: { item: tradedUnder(query) } });
    if (query.status) and.push({ status: query.status });
    if (query.search) {
      const contains = query.search;
      and.push({
        OR: [
          { itemUnit: { item: { name: { contains } } } },
          { itemUnit: { item: { itemClass: { is: { name: { contains } } } } } },
          { itemUnit: { unit: { name: { contains } } } },
          { itemUnit: { unit: { code: { contains } } } },
        ],
      });
    }
    const where: Prisma.ItemPriceWhereInput = { AND: and };
    const [rows, total] = await this.db.$transaction([
      this.db.itemPrice.findMany({
        ...paginationArgs(query),
        where,
        select: priceSelect,
        // The price in force sits above its history.
        orderBy: sortedBy("ItemPrice", query, [{ status: "asc" }, { createdAt: "desc" }]),
      }),
      this.db.itemPrice.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  async find(id: string) {
    const row = await this.db.itemPrice.findUnique({ where: { id }, select: priceSelect });
    if (!row) throw new NotFoundError("Item price");
    return present(row);
  }

  /** The item units a price can be set for: every active unit of every active item. */
  async options() {
    const itemUnits = await this.db.itemUnit.findMany({
      // Units of what is sold: not a Class, nothing under it.
      where: { status: "active", item: { status: "active", parentId: { not: null }, items: { none: {} } } },
      select: {
        id: true, factorialValue: true,
        item: { select: { id: true, name: true, baseUnit: unitSelect, ...itemPlaceSelect } },
        unit: unitSelect,
        itemPrices: { where: { status: "active" }, select: { id: true, price: true }, take: 1 },
      },
      orderBy: [{ item: { name: "asc" } }, { unit: { name: "asc" } }],
    });
    return {
      itemUnits: itemUnits.map(({ itemPrices, item: { itemClass, ...item }, ...itemUnit }) => ({
        ...itemUnit,
        item: { ...item, path: pathOf({ name: item.name, itemClass }) },
        currentPrice: itemPrices[0] ? Number(itemPrices[0].price) : null,
      })),
    };
  }

  private async assertItemUnit(tx: Tx, itemUnitId: string) {
    const itemUnit = await tx.itemUnit.findUnique({ where: { id: itemUnitId }, select: { status: true } });
    if (!itemUnit) throw new NotFoundError("Item unit");
    if (itemUnit.status !== "active") throw new BusinessError("ITEM_UNIT_INACTIVE", "That item unit is not active");
  }

  /** Switches off every other active price of an item unit, keeping `keepId` on. */
  private retireOthers(tx: Tx, itemUnitId: string, keepId?: string) {
    return tx.itemPrice.updateMany({
      where: { itemUnitId, status: "active", id: keepId ? { not: keepId } : undefined },
      data: { status: "inactive" },
    });
  }

  /** A new price takes over from the one in force, which stays on record as inactive. */
  create(input: CreateItemPrice, userId: string) {
    return this.db.$transaction(async (tx) => {
      await this.assertItemUnit(tx, input.itemUnitId);
      const replaced = await this.retireOthers(tx, input.itemUnitId);
      const row = await tx.itemPrice.create({
        data: { itemUnitId: input.itemUnitId, price: input.price, createdBy: userId },
        select: priceSelect,
      });
      return { ...present(row), replaced: replaced.count };
    });
  }

  update(id: string, input: UpdateItemPrice) {
    return this.db.$transaction(async (tx) => {
      const current = await tx.itemPrice.findUnique({ where: { id }, select: { itemUnitId: true, status: true } });
      if (!current) throw new NotFoundError("Item price");
      const itemUnitId = input.itemUnitId ?? current.itemUnitId;
      if (itemUnitId !== current.itemUnitId) {
        await this.assertItemUnit(tx, itemUnitId);
        // Moving an active price onto another item unit takes over there too.
        if (current.status === "active") await this.retireOthers(tx, itemUnitId, id);
      }
      const row = await tx.itemPrice.update({
        where: { id }, data: { itemUnitId, price: input.price }, select: priceSelect,
      });
      return present(row);
    });
  }

  /** Toggles a price on or off. Switching one on switches off the one it replaces. */
  changeStatus(id: string) {
    return this.db.$transaction(async (tx) => {
      const current = await tx.itemPrice.findUnique({ where: { id }, select: { itemUnitId: true, status: true } });
      if (!current) throw new NotFoundError("Item price");
      const status = current.status === "active" ? "inactive" : "active";
      const replaced = status === "active" ? (await this.retireOthers(tx, current.itemUnitId, id)).count : 0;
      const row = await tx.itemPrice.update({ where: { id }, data: { status }, select: priceSelect });
      return { ...present(row), replaced };
    });
  }
}
