/**
 * Gives every item its base unit's 1:1 entry (`ItemUnit`) when it has none.
 *
 * Prices hang off an item unit, and a sale reads the price of the item's base
 * unit — so an item created before that entry was made automatically could
 * not be priced or sold until someone added it by hand on the Item units page.
 *
 * Classes are skipped: they are never sold. Touches nothing else. An entry that is there but switched off, or whose
 * factor is not 1, is only reported: it may carry prices, and which figure is
 * right is for a person to decide.
 *
 *   pnpm items:base-units            # what it would do
 *   pnpm items:base-units --apply
 */
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";

const db = new PrismaClient();
const apply = process.argv.slice(2).includes("--apply");
const say = (line: string) => console.log(`${apply ? "" : "[dry run] "}${line}`);

async function main() {
  const items = await db.item.findMany({
    // A Class is never sold, so it needs no entry.
    where: { baseUnitId: { not: null }, parentId: { not: null } },
    select: {
      id: true,
      name: true,
      baseUnitId: true,
      baseUnit: { select: { code: true } },
      itemUnits: { select: { id: true, unitId: true, factorialValue: true, status: true } },
    },
    orderBy: { name: "asc" },
  });

  let added = 0;
  let flagged = 0;
  for (const item of items) {
    const base = item.itemUnits.find((unit) => unit.unitId === item.baseUnitId);
    const code = item.baseUnit?.code ?? "?";
    if (!base) {
      say(`${item.name}: add ${code} × 1`);
      if (apply) await db.itemUnit.create({ data: { itemId: item.id, unitId: item.baseUnitId!, factorialValue: 1 } });
      added += 1;
      continue;
    }
    if (base.status !== "active" || base.factorialValue !== 1) {
      console.log(`CHECK ${item.name}: its ${code} entry is ${base.status}, factor ${base.factorialValue} — fix it on the Item units page`);
      flagged += 1;
    }
  }

  console.log(`\n${items.length} items with a base unit; ${added} ${apply ? "given" : "need"} the 1:1 entry; ${flagged} to check by hand.`);
  if (!apply && added) console.log("Nothing written. Run again with --apply.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
