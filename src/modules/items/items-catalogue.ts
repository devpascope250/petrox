import { sortedBy } from "../../shared/pagination/sorting.js";
import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginatedData, paginationArgs } from "../../shared/pagination/index.js";
import { BusinessError, ConflictError, NotFoundError } from "../../utils/errors.js";
import type { ItemCatalogueQuery } from "./items.schema.js";

/**
 * The item tree read by level.
 *
 * The tree is `Item.parentId` and nothing else, so a row's level is where it
 * sits, not something stored on it:
 *
 *   depth 0 — Class     (Fuel, Bay)
 *   depth 1 — Item      (PMS, AGO — or Petrol, grouping categories)
 *   depth 2 — Category  (whatever an Item is split into)
 *
 * What is bought, stocked and sold is the end of a branch: a Category, or an
 * Item that has none. That is what the catalogue lists. Classes, and Items
 * that group Categories, are the filters above it.
 */
export const MAX_DEPTH = 2;

type Db = PrismaClient | Prisma.TransactionClient;

const catalogueSelect = {
  id: true,
  name: true,
  descriptions: true,
  itemCode: true,
  isService: true,
  expirationDate: true,
  status: true,
  parentId: true,
  baseUnit: { select: { id: true, code: true, name: true } },
  itemUnits: {
    where: { status: "active" },
    select: {
      id: true,
      unitId: true,
      factorialValue: true,
      barcode: true,
      unit: { select: { id: true, code: true, name: true } },
      // The price in force: an item unit has at most one active price.
      itemPrices: { where: { status: "active" }, select: { id: true, price: true }, take: 1 },
    },
    orderBy: { factorialValue: "asc" },
  },
  toleranceRates: { where: { status: "active" }, select: { id: true, maxRate: true }, take: 1 },
  itemClass: {
    select: { id: true, name: true, parentId: true, itemClass: { select: { id: true, name: true } } },
  },
} satisfies Prisma.ItemSelect;

type CatalogueRecord = Prisma.ItemGetPayload<{ select: typeof catalogueSelect }>;

/** Names the row by its place: Class › Item › Category. */
function placed(record: CatalogueRecord) {
  const { itemClass: parent, itemUnits, toleranceRates, ...rest } = record;
  const grandparent = parent?.itemClass ?? null;
  const ref = (node: { id: string; name: string }) => ({ id: node.id, name: node.name });
  return {
    ...rest,
    expirationDate: dayOf(rest.expirationDate),
    units: itemUnits.map(({ itemPrices, ...unit }) => ({
      ...unit,
      price: itemPrices[0] ? { id: itemPrices[0].id, amount: Number(itemPrices[0].price) } : null,
    })),
    tolerance: toleranceRates[0] ?? null,
    class: grandparent ? ref(grandparent) : parent ? ref(parent) : null,
    item: grandparent && parent ? ref(parent) : ref(record),
    category: grandparent ? ref(record) : null,
  };
}

/** A stored calendar day as `2027-06-30`, or null. */
export const dayOf = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);

export class ItemsCatalogue {
  constructor(private db: PrismaClient) {}

  /**
   * Classes and Items — the two levels a filter or a parent is chosen from.
   * Few, so returned whole; the Categories under them are what grows, and
   * those are paged.
   */
  /**
   * Every name on record as its place, `[Class]`, `[Class, Item]` or
   * `[Class, Item, Category]` — for the import template's drop-downs, which
   * offer what exists and still take a new name. Active ones only.
   */
  async names() {
    const rows = await this.db.item.findMany({
      where: { status: "active" },
      orderBy: { name: "asc" },
      select: { name: true, itemClass: { select: { name: true, itemClass: { select: { name: true } } } } },
    });
    return rows.map((row) => pathOf(row));
  }

  async groups() {
    const rows = await this.db.item.findMany({
      where: { OR: [{ parentId: null }, { itemClass: { is: { parentId: null } } }] },
      // Oldest first: the Items page opens on the first Class (Fuel), not the
      // first by name.
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        descriptions: true,
        itemCode: true,
        isService: true,
        expirationDate: true,
        status: true,
        parentId: true,
        baseUnitId: true,
        _count: { select: { items: true } },
      },
    });
    return rows.map(({ _count, ...row }) => ({
      ...row,
      expirationDate: dayOf(row.expirationDate),
      level: row.parentId ? ("item" as const) : ("class" as const),
      childCount: _count.items,
    }));
  }

  /** The ends of the branches under the chosen Class or Item, a page at a time. */
  async list(query: ItemCatalogueQuery) {
    const and: Prisma.ItemWhereInput[] = [tradedUnder(query)];
    if (query.status) and.push({ status: query.status });
    if (query.search) {
      const contains = query.search;
      and.push({
        OR: [
          { name: { contains } },
          { descriptions: { contains } },
          { itemCode: { contains } },
          { itemClass: { is: { name: { contains } } } },
          { itemClass: { is: { itemClass: { is: { name: { contains } } } } } },
        ],
      });
    }
    const where: Prisma.ItemWhereInput = { AND: and };
    const [records, total] = await this.db.$transaction([
      this.db.item.findMany({
        ...paginationArgs(query),
        where,
        orderBy: sortedBy("Item", query, [{ itemClass: { name: "asc" } }, { name: "asc" }]),
        select: catalogueSelect,
      }),
      this.db.item.count({ where }),
    ]);
    return paginatedData(records.map(placed), total, query);
  }
}

/** How deep `id` sits: 0 for a Class. */
export async function depthOf(db: Db, id: string): Promise<number> {
  let depth = 0;
  let current = await db.item.findUnique({ where: { id }, select: { parentId: true } });
  if (!current) throw new NotFoundError("Parent item not found");
  const seen = new Set([id]);
  while (current?.parentId && !seen.has(current.parentId)) {
    seen.add(current.parentId);
    depth += 1;
    current = await db.item.findUnique({ where: { id: current.parentId }, select: { parentId: true } });
  }
  return depth;
}

/** Levels below `id`: 0 when nothing hangs under it. */
async function heightOf(db: Db, id: string): Promise<number> {
  const children = await db.item.findMany({ where: { parentId: id }, select: { id: true } });
  if (children.length === 0) return 0;
  const grandchild = await db.item.findFirst({
    where: { parentId: { in: children.map((child) => child.id) } },
    select: { id: true },
  });
  return grandchild ? 2 : 1;
}

/** True when `candidate` is `id` or sits somewhere under it. */
async function isWithin(db: Db, candidate: string, id: string): Promise<boolean> {
  const seen = new Set<string>();
  let current: string | null = candidate;
  while (current && !seen.has(current)) {
    if (current === id) return true;
    seen.add(current);
    current = (await db.item.findUnique({ where: { id: current }, select: { parentId: true } }))?.parentId ?? null;
  }
  return false;
}

/**
 * Refuses a place that breaks the Class › Item › Category shape, or a name the
 * same parent already holds — the import finds records by name under their
 * parent, so two "PMS" under Fuel would make the sheet ambiguous.
 */
export async function assertPlacement(
  db: Db,
  input: { id?: string; name: string; parentId?: string | null },
) {
  const parentId = input.parentId ?? null;
  if (parentId) {
    if (input.id && (await isWithin(db, parentId, input.id))) {
      throw new BusinessError("ITEM_PARENT_CYCLE", "An item cannot be placed under itself or under one of its own");
    }
    const depth = (await depthOf(db, parentId)) + 1;
    const height = input.id ? await heightOf(db, input.id) : 0;
    if (depth + height > MAX_DEPTH) {
      throw new BusinessError(
        "ITEM_TOO_DEEP",
        depth > MAX_DEPTH
          ? "A category cannot hold items — choose a class or an item as the parent"
          : "This would push what sits under it below Category — move or empty it first",
      );
    }
  }
  const twin = await db.item.findFirst({
    where: { parentId, name: input.name.trim(), ...(input.id ? { id: { not: input.id } } : {}) },
    select: { id: true },
  });
  if (twin) {
    throw new ConflictError("ITEM_NAME_TAKEN", `"${input.name.trim()}" already exists at that place`);
  }
}

/**
 * What the Items, Item units and Item prices pages list under the chosen Class
 * or Item: only what is traded — not a Class, and nothing under it. The record
 * picked in the filter is a group, so it is never a row of its own, even when
 * an older entry (a unit given to a Class) hangs off it.
 */
export function tradedUnder(query: { classId?: string; itemId?: string }): Prisma.ItemWhereInput {
  const and: Prisma.ItemWhereInput[] = [{ parentId: { not: null } }, { items: { none: {} } }];
  // An Item with nothing under it is itself what is sold, so it lists itself.
  if (query.itemId) and.push({ OR: [{ id: query.itemId }, { parentId: query.itemId }] });
  else if (query.classId) {
    and.push({ OR: [{ parentId: query.classId }, { itemClass: { is: { parentId: query.classId } } }] });
  }
  return { AND: and };
}

/** What a list needs to name an item by its place: Fuel › PMS. */
export const itemPlaceSelect = {
  itemClass: { select: { name: true, itemClass: { select: { name: true } } } },
} satisfies Prisma.ItemSelect;

type Placed = { name: string; itemClass?: { name: string; itemClass?: { name: string } | null } | null };

/** Class › Item › Category names, from the top down to `item`. */
export function pathOf(item: Placed): string[] {
  const parent = item.itemClass;
  return [parent?.itemClass?.name, parent?.name, item.name].filter((name): name is string => Boolean(name));
}
