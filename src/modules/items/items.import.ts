import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { importRows, text, type SheetImportInput, type SheetImportResult } from "../../shared/import/sheet-import.js";
import { BusinessError, ConflictError } from "../../utils/errors.js";
import { assertItemCodeFree } from "./items.repository.js";

/**
 * Items from the filled-in template, one row per thing that is traded.
 *
 * A row names its place by name — Class, Item and, when the Item is split,
 * Category — and each name is found under its parent or created there. So a
 * sheet can bring a whole new Class (Bay) with its Items in one go, and the
 * rows after the first simply find the Class the first one made.
 *
 * The last name on the row is the record the row is about. When it is already
 * there the row is refused, not updated: re-importing a corrected sheet must
 * not touch what went in the first time, and an edit belongs on the form.
 *
 * An optional Barcode goes on the traded record's base-unit entry; a code
 * already on another pack refuses the row.
 *
 * The base unit is matched by code or name against the company's active
 * units, and is never created from the sheet — a misspelt unit would
 * otherwise become a second "Litre".
 */
/**
 * A sheet's expiry cell as a calendar day. Excel hands a date cell over as an
 * ISO timestamp and a typed one as text; anything else is refused, not guessed.
 */
function dayFrom(value: unknown): Date | null {
  const raw = text(value);
  if (!raw) return null;
  const day = raw.slice(0, 10);
  const date = new Date(`${day}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new BusinessError("ITEM_EXPIRY_INVALID", `Expiration date "${raw.slice(0, 20)}" is not a date like 2027-06-30`);
  }
  return date;
}

export class ItemsImporter {
  constructor(private db: PrismaClient) {}

  async run(input: SheetImportInput): Promise<SheetImportResult> {
    const units = new Map<string, string>();
    for (const unit of await this.db.unit.findMany({
      where: { status: "active" },
      select: { id: true, code: true, name: true },
    })) {
      units.set(unit.code.trim().toLowerCase(), unit.id);
      units.set(unit.name.trim().toLowerCase(), unit.id);
    }

    /** Found or made under `parentId`; `made` says which. */
    const place = async (name: string, parentId: string | null, baseUnitId: string, traded = false, barcode: string | null = null) => {
      const found = await this.db.item.findFirst({ where: { parentId, name }, select: { id: true } });
      if (found) return { id: found.id, made: false };
      const made = await this.db.item.create({
        // What the row is about gets its base unit's 1:1 entry, so it can be
        // priced straight away. A Class or Item made only to hold it is not
        // sold, so it is left without one.
        data: {
          name, parentId, baseUnitId,
          ...(traded ? { itemUnits: { create: { unitId: baseUnitId, factorialValue: 1, barcode } } } : {}),
        },
        select: { id: true },
      });
      return { id: made.id, made: true };
    };

    return importRows(input.rows, async (row) => {
      const className = text(row.class);
      const itemName = text(row.item);
      const categoryName = text(row.category);
      const unitName = text(row.baseUnit);
      if (!className) throw new BusinessError("ITEM_CLASS_REQUIRED", "Class is required");
      if (!itemName) throw new BusinessError("ITEM_NAME_REQUIRED", "Item is required");
      if (!unitName) throw new BusinessError("ITEM_UNIT_REQUIRED", "Base unit is required");
      for (const name of [className, itemName, categoryName]) {
        if (name && name.length > 191) throw new BusinessError("ITEM_NAME_TOO_LONG", `"${name.slice(0, 40)}…" is too long`);
      }
      const baseUnitId = units.get(unitName.toLowerCase());
      if (!baseUnitId) {
        throw new BusinessError("ITEM_UNIT_UNKNOWN", `Base unit "${unitName}" does not exist — add it on the Units page first`);
      }
      const path = [className, itemName, categoryName].filter(Boolean).join(" › ");
      // The item's own code and expiry, both optional, on the record the row is about.
      const itemCode = text(row.itemCode) || null;
      if (itemCode && itemCode.length > 64) throw new BusinessError("ITEM_CODE_TOO_LONG", "An item code is at most 64 characters");
      const expirationDate = dayFrom(row.expirationDate);
      // The code on the base-unit pack, when the sheet gives one.
      const barcode = text(row.barcode) || null;
      if (barcode && (barcode.length > 64 || !/^[\x21-\x7E]+$/.test(barcode))) {
        throw new BusinessError("ITEM_BARCODE_INVALID", `Barcode "${barcode.slice(0, 40)}" is not a valid code`);
      }

      // Checked before anything is created, so a refused row leaves no
      // half-made Class or Item behind it.
      const klass = await this.db.item.findFirst({ where: { parentId: null, name: className }, select: { id: true } });
      const item = klass
        ? await this.db.item.findFirst({ where: { parentId: klass.id, name: itemName }, select: { id: true } })
        : null;
      const category = item && categoryName
        ? await this.db.item.findFirst({ where: { parentId: item.id, name: categoryName }, select: { id: true } })
        : null;
      if (categoryName ? category : item) throw new ConflictError("ITEM_EXISTS", `${path} is already on record`);
      await assertItemCodeFree(this.db, itemCode);
      if (barcode) {
        const taken = await this.db.itemUnit.findUnique({
          where: { barcode }, select: { item: { select: { name: true } } },
        });
        if (taken) throw new ConflictError("ITEM_UNIT_BARCODE_TAKEN", `Barcode ${barcode} is already on ${taken.item.name}`);
      }

      const classId = (await place(className, null, baseUnitId)).id;
      const itemId = (await place(itemName, classId, baseUnitId, !categoryName, categoryName ? null : barcode)).id;
      const leafId = categoryName ? (await place(categoryName, itemId, baseUnitId, true, barcode)).id : itemId;
      const description = text(row.description);
      if (description || itemCode || expirationDate) {
        await this.db.item.update({
          where: { id: leafId },
          data: { descriptions: description || undefined, itemCode, expirationDate },
        });
      }
      return leafId;
    });
  }
}
