import type { Prisma, PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import type { PaginationQuery } from "../../shared/validation/index.js";
import { ConflictError, NotFoundError } from "../../utils/errors.js";
import { assertPlacement } from "./items-catalogue.js";
import { CreateItemSchema, CreateUnitSchema } from "./items.schema.js";


/** The listed units plus the base unit at 1:1, never the base twice. */
export function withBaseUnit(units: { unitId: string; factorialValue: number }[], baseUnitId?: string | null) {
  const others = units.filter((unit) => unit.unitId !== baseUnitId);
  return baseUnitId ? [{ unitId: baseUnitId, factorialValue: 1 }, ...others] : others;
}

/**
 * Gives the item its base unit's 1:1 entry when it has none. One already
 * there is left as it is — prices hang off it.
 */
export async function ensureBaseUnit(db: Prisma.TransactionClient | PrismaClient, itemId: string, baseUnitId?: string | null) {
  if (!baseUnitId) return;
  const found = await db.itemUnit.findUnique({ where: { unitId_itemId: { unitId: baseUnitId, itemId } }, select: { id: true } });
  if (!found) await db.itemUnit.create({ data: { itemId, unitId: baseUnitId, factorialValue: 1 } });
}

/** One code names one item: saying which item already has it beats a bare conflict. */
export async function assertItemCodeFree(db: Pick<PrismaClient, "item">, itemCode: string | null | undefined, exceptId?: string) {
  if (!itemCode) return;
  const taken = await db.item.findUnique({ where: { itemCode }, select: { id: true, name: true } });
  if (taken && taken.id !== exceptId) {
    throw new ConflictError("ITEM_CODE_TAKEN", `Item code ${itemCode} is already on ${taken.name}`, { fields: ["itemCode"] });
  }
}

export class ItemsRepository {
  constructor(private db: PrismaClient) {}

  async list() {
    const items = await this.db.item.findMany({orderBy: { createdAt: "desc" }, include: {toleranceRates: {where: {status: "active"}}} });
     return items;
  }

  async create(data: CreateItemSchema) {
    await assertPlacement(this.db, { name: data.name, parentId: data.parentId });
    await assertItemCodeFree(this.db, data.itemCode);
    return this.db.item.create({
      data: {
        name: data.name,
        descriptions: data.descriptions,
        itemCode: data.itemCode,
        expirationDate: data.expirationDate,
        isService: data.isService,
        baseUnitId: data.baseUnitId,
        parentId: data.parentId,
        itemUnits: {
          createMany: {
            // The base unit's own 1:1 entry is made with the item: it is what
            // the item is priced and sold in, so without it nothing can be. A
            // Class is never sold, so it gets none.
            data: withBaseUnit(data.units ?? [], data.parentId ? data.baseUnitId : null)
          }
        }
      }
    });
  }

  async update(id: string, data: CreateItemSchema) {
    if(! await this.find(id)) throw new NotFoundError();
    await assertPlacement(this.db, { id, name: data.name, parentId: data.parentId });
    await assertItemCodeFree(this.db, data.itemCode, id);
    return await this.db.$transaction(async(tx) => {
      await tx.item.update({ where: {id},data: {
        baseUnitId: data.baseUnitId, parentId: data.parentId, name: data.name, descriptions: data.descriptions,
        itemCode: data.itemCode, expirationDate: data.expirationDate, isService: data.isService,
      }});
      // No `units` in the request means "leave the units alone" — they are
      // managed on their own page too, and an item edit must not wipe them.
      if (data.parentId) await ensureBaseUnit(tx, id, data.baseUnitId);
      const units = data.units;
      if (!units) return [];

      // The base unit's own 1:1 entry is never in the form's list (it is the
      // base, not another unit), yet prices hang off it — so it is kept.
      const kept = [...units.map((unt) => unt.unitId), ...(data.baseUnitId ? [data.baseUnitId] : [])];
      const dropped = { itemId: id, unitId: { notIn: kept } };
      // A unit with prices set is switched off, not deleted: its prices are history.
      await tx.itemUnit.updateMany({ where: { ...dropped, itemPrices: { some: {} } }, data: { status: "inactive" } });
      await tx.itemUnit.deleteMany({ where: { ...dropped, itemPrices: { none: {} } } });

      const itemUnits = units.map(async(dt) => {
        return await tx.itemUnit.upsert(
          {
            where: {
              unitId_itemId: {
                itemId: id,
                unitId: dt.unitId
              }
            },
            update: {
              factorialValue: dt.factorialValue,
            },
            create: {
              factorialValue: dt.factorialValue,
              itemId: id,
              unitId: dt.unitId
            }
          }
        )
      });

      return await Promise.all(itemUnits);
    });
    }

  async changeItemStatus(id: string) {
    const item = await this.find(id);
    if(!item) throw new NotFoundError();
    return await this.db.item.update({where: {id}, data: {status: item.status === "active" ? "inactive" : "active"}})
  }

  find(id: string) {
    return this.db.item.findUnique({ where: { id }});
  }

  async deleteItem(id: string) {
    if(! await this.find(id)) throw new NotFoundError();
    return this.db.item.deleteMany({where: {id}})
  }

  // for units

  listUnits() {
    return this.db.unit.findMany({orderBy: {createdAt: "desc"}, select: {id: true, name: true, code: true, status: true}});
  }

  createUnit(data: CreateUnitSchema) {
    return this.db.unit.create({data});
  }

  findUnit(id: string) {
    return this.db.unit.findUnique({where: {id: id}, select: {id: true, name: true, code: true, status: true}});
  }

  async deleteUnit(id: string) {
    if (! await this.findUnit(id)) throw new NotFoundError();
    return await this.db.unit.delete({where: {id}});
  }

   async changeUnitStatus(id: string) {
    const unit = await this.findUnit(id);
    if(!unit) throw new NotFoundError();
    return await this.db.unit.update({where: {id}, data: {status: unit.status === "active" ? "inactive" : "active"}})
  }

  async updateUnit(id: string, data: Prisma.UnitUncheckedCreateInput) {
    if (! await this.findUnit(id)) throw new NotFoundError(); 
    return await this.db.unit.update(
      {
        where: {
          id
        },
        data: {
          ...data
        }
      }
    )
  }

}