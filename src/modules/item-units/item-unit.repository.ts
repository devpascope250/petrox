import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, ConflictError, NotFoundError } from "../../utils/errors.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { itemPlaceSelect, pathOf, tradedUnder } from "../items/items-catalogue.js";
import type { ItemCatalogueQuery } from "../items/items.schema.js";
import type { CreateItemUnit, UpdateItemUnit } from "./item-unit.schema.js";

const unitSelect = { select: { id: true, name: true, code: true } } as const;

const itemUnitSelect = {
  id: true, itemId: true, unitId: true, factorialValue: true, barcode: true, status: true, createdAt: true,
  item: { select: { id: true, name: true, baseUnitId: true, baseUnit: unitSelect, ...itemPlaceSelect } },
  unit: unitSelect,
  // The price in force, so the list shows what each unit sells for.
  itemPrices: { where: { status: "active" }, select: { id: true, price: true }, take: 1 },
  _count: { select: { itemPrices: true } },
} satisfies Prisma.ItemUnitSelect;

function present({ itemPrices, _count, item: { baseUnitId, itemClass, ...item }, ...row }: Prisma.ItemUnitGetPayload<{ select: typeof itemUnitSelect }>) {
  return {
    ...row,
    // `path` names it by its place: Fuel › PMS.
    item: { ...item, path: pathOf({ name: item.name, itemClass }) },
    isBaseUnit: row.unitId === baseUnitId,
    currentPrice: itemPrices[0] ? Number(itemPrices[0].price) : null,
    priceCount: _count.itemPrices,
  };
}

/**
 * The units an item can be measured — and priced — in. There is no delete: a
 * unit that is no longer used is switched off, which keeps the prices set for
 * it on record.
 */
export class ItemUnitRepository {
  constructor(private db: PrismaClient) {}

  async list() {
    const rows = await this.db.itemUnit.findMany({
      select: itemUnitSelect,
      orderBy: [{ item: { name: "asc" } }, { factorialValue: "asc" }],
    });
    return rows.map(present);
  }

  /** The Item units page: one page, under the chosen Class or Item. */
  async page(query: ItemCatalogueQuery) {
    const and: Prisma.ItemUnitWhereInput[] = [];
    and.push({ item: tradedUnder(query) });
    if (query.status) and.push({ status: query.status });
    if (query.search) {
      const contains = query.search;
      and.push({
        OR: [
          { item: { name: { contains } } },
          { item: { itemClass: { is: { name: { contains } } } } },
          { unit: { name: { contains } } },
          { unit: { code: { contains } } },
          // A scan into the search box finds its pack.
          { barcode: { contains } },
        ],
      });
    }
    const where: Prisma.ItemUnitWhereInput = { AND: and };
    const [rows, total] = await this.db.$transaction([
      this.db.itemUnit.findMany({
        ...paginationArgs(query),
        where,
        select: itemUnitSelect,
        orderBy: sortedBy("ItemUnit", query, [{ item: { name: "asc" } }, { factorialValue: "asc" }]),
      }),
      this.db.itemUnit.count({ where }),
    ]);
    return paginatedData(rows.map(present), total, query);
  }

  async find(id: string) {
    const row = await this.db.itemUnit.findUnique({ where: { id }, select: itemUnitSelect });
    if (!row) throw new NotFoundError("Item unit");
    return present(row);
  }

  /** The pack a scanned code names — for a till or a receiving form. */
  async findByBarcode(barcode: string) {
    const row = await this.db.itemUnit.findUnique({ where: { barcode }, select: itemUnitSelect });
    if (!row) throw new NotFoundError("Item unit with this barcode");
    return present(row);
  }

  /** The active items and units the form offers. */
  async options() {
    const [items, units] = await Promise.all([
      this.db.item.findMany({
        // What is sold: not a Class, nothing under it.
        where: { status: "active", parentId: { not: null }, items: { none: {} } },
        select: {
          id: true, name: true, baseUnit: unitSelect,
          itemClass: { select: { id: true, name: true, itemClass: { select: { name: true } } } },
        },
        orderBy: { name: "asc" },
      }),
      this.db.unit.findMany({ where: { status: "active" }, ...unitSelect, orderBy: { name: "asc" } }),
    ]);
    return {
      items: items.map(({ itemClass, ...item }) => ({
        ...item,
        parent: itemClass ? { id: itemClass.id, name: itemClass.name } : null,
        path: pathOf({ name: item.name, itemClass }),
      })),
      units,
    };
  }

  private async assertPair(itemId: string, unitId: string, exceptId?: string) {
    const [item, unit, taken] = await Promise.all([
      this.db.item.findUnique({ where: { id: itemId }, select: { name: true } }),
      this.db.unit.findUnique({ where: { id: unitId }, select: { name: true } }),
      this.db.itemUnit.findUnique({ where: { unitId_itemId: { unitId, itemId } }, select: { id: true } }),
    ]);
    if (!item) throw new NotFoundError("Item");
    if (!unit) throw new NotFoundError("Unit");
    if (taken && taken.id !== exceptId) {
      throw new ConflictError("ITEM_UNIT_EXISTS", `${item.name} already has the unit ${unit.name}`);
    }
  }

  /** One code names one pack: saying which item already has it beats a bare conflict. */
  private async assertBarcodeFree(barcode: string | null | undefined, exceptId?: string) {
    if (!barcode) return;
    const taken = await this.db.itemUnit.findUnique({
      where: { barcode },
      select: { id: true, item: { select: { name: true } }, unit: { select: { name: true } } },
    });
    if (taken && taken.id !== exceptId) {
      throw new ConflictError("ITEM_UNIT_BARCODE_TAKEN",
        `Barcode ${barcode} is already on ${taken.item.name} per ${taken.unit.name}`, { fields: ["barcode"] });
    }
  }

  async create(input: CreateItemUnit) {
    await this.assertPair(input.itemId, input.unitId);
    await this.assertBarcodeFree(input.barcode);
    const row = await this.db.itemUnit.create({ data: input, select: itemUnitSelect });
    return present(row);
  }

  async update(id: string, input: UpdateItemUnit) {
    const current = await this.find(id);
    const itemId = input.itemId ?? current.itemId;
    const unitId = input.unitId ?? current.unitId;
    if (itemId !== current.itemId || unitId !== current.unitId) {
      // Prices were set for this item in this unit; pointing the row elsewhere
      // would quietly re-label them.
      if (current.priceCount > 0) {
        throw new BusinessError("ITEM_UNIT_HAS_PRICES",
          "Prices are set for this item unit, so its item and unit cannot change. Switch it off and add a new one instead.");
      }
      await this.assertPair(itemId, unitId, id);
    }
    await this.assertBarcodeFree(input.barcode, id);
    const row = await this.db.itemUnit.update({
      where: { id },
      data: { itemId, unitId, factorialValue: input.factorialValue, barcode: input.barcode },
      select: itemUnitSelect,
    });
    return present(row);
  }

  async changeStatus(id: string) {
    const current = await this.find(id);
    const row = await this.db.itemUnit.update({
      where: { id }, data: { status: current.status === "active" ? "inactive" : "active" }, select: itemUnitSelect,
    });
    return present(row);
  }
}
