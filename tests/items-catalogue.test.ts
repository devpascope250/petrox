import { describe, expect, it } from "vitest";
import { assertPlacement } from "../src/modules/items/items-catalogue.js";
import { ItemsImporter } from "../src/modules/items/items.import.js";

/**
 * The item tree is Class › Item › Category and nothing deeper, with names
 * unique under their parent — the import finds records by those names, so
 * both rules are what keep a re-imported sheet from doubling the catalogue.
 */

type Row = { id: string; name: string; parentId: string | null; baseUnitId?: string; descriptions?: string };

/** Just enough of Prisma's `item` and `unit` for these rules, over an array. */
function fakeDb(seed: Row[]) {
  const rows = [...seed];
  let next = 1;
  const matches = (row: Row, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([key, value]) => {
      if (key === "id" && value && typeof value === "object" && "not" in value) return row.id !== value.not;
      if (key === "parentId" && value && typeof value === "object" && "in" in value) {
        return (value.in as string[]).includes(row.parentId ?? "");
      }
      if (key === "name") return row.name.toLowerCase() === String(value).toLowerCase();
      return (row as Record<string, unknown>)[key] === value;
    });
  const db = {
    rows,
    item: {
      findUnique: async ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id) ?? null,
      findFirst: async ({ where }: { where: Record<string, unknown> }) => rows.find((row) => matches(row, where)) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => rows.filter((row) => matches(row, where)),
      create: async ({ data }: { data: Omit<Row, "id"> }) => {
        const row = { id: `new-${next++}`, ...data };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const row = rows.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    // Codes already on a pack.
    itemUnit: {
      findUnique: async ({ where }: { where: { barcode: string } }) =>
        where.barcode === "6001234567890" ? { item: { name: "Engine oil" } } : null,
    },
    unit: {
      findMany: async () => [{ id: "unit-l", code: "L", name: "Litre" }, { id: "unit-pc", code: "PC", name: "Piece" }],
    },
  };
  return db;
}

const tree = (): Row[] => [
  { id: "fuel", name: "Fuel", parentId: null },
  { id: "pms", name: "PMS", parentId: "fuel" },
  { id: "lubes", name: "Lubricants", parentId: "fuel" },
  { id: "engine-oil", name: "Engine oil", parentId: "lubes" },
];

describe("where an item may sit", () => {
  it("takes a Class, an Item under a Class, and a Category under an Item", async () => {
    const db = fakeDb(tree()) as never;
    await expect(assertPlacement(db, { name: "Bay", parentId: null })).resolves.toBeUndefined();
    await expect(assertPlacement(db, { name: "AGO", parentId: "fuel" })).resolves.toBeUndefined();
    await expect(assertPlacement(db, { name: "Gear oil", parentId: "lubes" })).resolves.toBeUndefined();
  });

  it("refuses anything under a Category", async () => {
    const db = fakeDb(tree()) as never;
    await expect(assertPlacement(db, { name: "5W-30", parentId: "engine-oil" }))
      .rejects.toMatchObject({ code: "ITEM_TOO_DEEP" });
  });

  it("refuses moving an Item that has Categories under another Item", async () => {
    const db = fakeDb(tree()) as never;
    await expect(assertPlacement(db, { id: "lubes", name: "Lubricants", parentId: "pms" }))
      .rejects.toMatchObject({ code: "ITEM_TOO_DEEP" });
  });

  it("refuses a Class under its own Item", async () => {
    const db = fakeDb(tree()) as never;
    await expect(assertPlacement(db, { id: "fuel", name: "Fuel", parentId: "pms" }))
      .rejects.toMatchObject({ code: "ITEM_PARENT_CYCLE" });
  });

  it("refuses a name the same parent already holds, but not elsewhere", async () => {
    const db = fakeDb([...tree(), { id: "bay", name: "Bay", parentId: null }]) as never;
    await expect(assertPlacement(db, { name: "pms", parentId: "fuel" }))
      .rejects.toMatchObject({ code: "ITEM_NAME_TAKEN" });
    await expect(assertPlacement(db, { name: "PMS", parentId: "bay" })).resolves.toBeUndefined();
    // Saving an item under its own name is not a clash with itself.
    await expect(assertPlacement(db, { id: "pms", name: "PMS", parentId: "fuel" })).resolves.toBeUndefined();
  });
});

describe("importing items from the sheet", () => {
  it("brings a new Class with its Items and Categories, making each group once", async () => {
    const db = fakeDb(tree());
    const result = await new ItemsImporter(db as never).run({
      rows: [
        { row: 2, class: "Bay", item: "Car wash", baseUnit: "PC", description: "Full wash" },
        { row: 3, class: "Bay", item: "Tyres", category: "13 inch", baseUnit: "piece" },
        { row: 4, class: "Bay", item: "Tyres", category: "14 inch", baseUnit: "PC" },
        { row: 5, class: "Fuel", item: "Lubricants", category: "Gear oil", baseUnit: "L" },
      ],
    });
    expect(result).toEqual({ created: 4, errors: [] });
    const bay = db.rows.filter((row) => row.name === "Bay");
    const tyres = db.rows.filter((row) => row.name === "Tyres");
    expect(bay).toHaveLength(1);
    expect(tyres).toHaveLength(1);
    expect(tyres[0].parentId).toBe(bay[0].id);
    expect(db.rows.find((row) => row.name === "Car wash")).toMatchObject({ descriptions: "Full wash", baseUnitId: "unit-pc" });
    expect(db.rows.find((row) => row.name === "Gear oil")?.parentId).toBe("lubes");
  });

  it("refuses rows already on record, so the same sheet twice adds nothing", async () => {
    const db = fakeDb(tree());
    const importer = new ItemsImporter(db as never);
    const rows = [{ row: 2, class: "Bay", item: "Tyres", category: "13 inch", baseUnit: "PC" }];
    await importer.run({ rows });
    const size = db.rows.length;
    const again = await importer.run({
      rows: [...rows, { row: 3, class: "Fuel", item: "PMS", baseUnit: "L" }],
    });
    expect(again.created).toBe(0);
    expect(again.errors.map((error) => error.row)).toEqual([2, 3]);
    expect(again.errors[0].message).toContain("Bay › Tyres › 13 inch");
    expect(db.rows).toHaveLength(size);
  });

  it("refuses an unknown unit without leaving a half-made Class behind", async () => {
    const db = fakeDb(tree());
    const result = await new ItemsImporter(db as never).run({
      rows: [
        { row: 2, class: "Bay", item: "Car wash", baseUnit: "Box" },
        { row: 3, class: "Bay", baseUnit: "PC" },
      ],
    });
    expect(result.created).toBe(0);
    expect(result.errors).toEqual([
      { row: 2, message: 'Base unit "Box" does not exist — add it on the Units page first' },
      { row: 3, message: "Item is required" },
    ]);
    expect(db.rows.some((row) => row.name === "Bay")).toBe(false);
  });
});

describe("an item's base unit entry", () => {
  it("is added at 1:1 with the units listed, never twice", async () => {
    const { withBaseUnit } = await import("../src/modules/items/items.repository.js");
    expect(withBaseUnit([{ unitId: "box", factorialValue: 12 }], "l")).toEqual([
      { unitId: "l", factorialValue: 1 },
      { unitId: "box", factorialValue: 12 },
    ]);
    expect(withBaseUnit([{ unitId: "l", factorialValue: 5 }], "l")).toEqual([{ unitId: "l", factorialValue: 1 }]);
    expect(withBaseUnit([], null)).toEqual([]);
  });

  it("is made for what an imported row sells, not for the groups made to hold it", async () => {
    const db = fakeDb(tree());
    await new ItemsImporter(db as never).run({
      rows: [
        { row: 2, class: "Bay", item: "Car wash", baseUnit: "PC" },
        { row: 3, class: "Bay", item: "Tyres", category: "13 inch", baseUnit: "PC" },
      ],
    });
    const unitsOf = (name: string) =>
      (db.rows.find((row) => row.name === name) as unknown as { itemUnits?: unknown }).itemUnits;
    const base = { create: { unitId: "unit-pc", factorialValue: 1, barcode: null } };
    expect(unitsOf("Car wash")).toEqual(base);
    expect(unitsOf("13 inch")).toEqual(base);
    expect(unitsOf("Bay")).toBeUndefined();
    expect(unitsOf("Tyres")).toBeUndefined();
  });

  it("puts a sheet's barcode on the sold record's base unit, and refuses one already used", async () => {
    const db = fakeDb(tree());
    const result = await new ItemsImporter(db as never).run({
      rows: [
        { row: 2, class: "Bay", item: "Tyres", category: "14 inch", baseUnit: "PC", barcode: " 6009876543210 " },
        { row: 3, class: "Bay", item: "Wipers", baseUnit: "PC", barcode: "6001234567890" },
      ],
    });
    const unitsOf = (name: string) =>
      (db.rows.find((row) => row.name === name) as unknown as { itemUnits?: unknown } | undefined)?.itemUnits;
    expect(unitsOf("14 inch")).toEqual({ create: { unitId: "unit-pc", factorialValue: 1, barcode: "6009876543210" } });
    expect(unitsOf("Tyres")).toBeUndefined();
    expect(db.rows.some((row) => row.name === "Wipers")).toBe(false);
    expect(JSON.stringify(result)).toContain("Barcode 6001234567890 is already on Engine oil");
  });

  it("saves an optional item code and expiry on the row's record, and refuses a date it cannot read", async () => {
    const db = fakeDb(tree());
    const result = await new ItemsImporter(db as never).run({
      rows: [
        { row: 2, class: "Bay", item: "Oil filter", baseUnit: "PC", itemCode: " OF-001 ", expirationDate: "2027-06-30T00:00:00.000Z" },
        { row: 3, class: "Bay", item: "Air filter", baseUnit: "PC" },
        { row: 4, class: "Bay", item: "Coolant", baseUnit: "L", expirationDate: "31/02/2027" },
      ],
    });
    const row = (name: string) =>
      db.rows.find((r) => r.name === name) as unknown as { itemCode?: string; expirationDate?: Date } | undefined;
    expect(row("Oil filter")?.itemCode).toBe("OF-001");
    expect(row("Oil filter")?.expirationDate?.toISOString().slice(0, 10)).toBe("2027-06-30");
    expect(row("Air filter")?.itemCode).toBeUndefined();
    expect(row("Coolant")).toBeUndefined();
    expect(JSON.stringify(result)).toContain("is not a date like 2027-06-30");
  });
});
