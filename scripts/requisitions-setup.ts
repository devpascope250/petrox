/**
 * Adds what requisitions need to a database that is not seeded — production,
 * whose modules were arranged by hand and must not be rearranged.
 *
 * Touches nothing else: no other module's parent or sorting, no other role.
 *   - the `REQUISITIONS` module, under the parent you name, last among its siblings
 *     (left where it is if it already exists)
 *   - its permissions: requisitions.read/create/edit/delete/manage/approve
 *   - every one of them granted to `System Administrator`
 *   - the seven `RequisitionStep` rows
 *
 *   pnpm requisitions:setup                              # what it would do
 *   pnpm requisitions:setup --parent PSS_STOCK_MANAGEMENT --apply
 */
import "dotenv/config";
import { PrismaClient, type RequisitionStepName } from "../prisma/generated/prisma/client.js";

const db = new PrismaClient();

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const parentAt = args.indexOf("--parent");
const parentCode = parentAt === -1 ? "PSS_STOCK_MANAGEMENT" : args[parentAt + 1];

const MODULE = { code: "REQUISITIONS", name: "Requisitions", icon: "ClipboardList" };
const ADMIN_ROLE = "System Administrator";

const PERMISSIONS = [
  ["requisitions.read", "View Requisitions"],
  ["requisitions.create", "Create Requisitions"],
  ["requisitions.edit", "Edit Requisitions"],
  ["requisitions.delete", "Delete Requisitions"],
  ["requisitions.manage", "Manage Requisitions"],
  ["requisitions.approve", "Approve Requisitions"],
].map(([code, name]) => ({ code: code!, name: name!, description: `${name} permission` }));

// Same wording and levels as prisma/seed.ts. Level 0 is off the ladder.
const STEPS: Array<{ step: RequisitionStepName; level: number; description: string }> = [
  { step: "submitted", level: 1, description: "Raised by the station, waiting for a decision" },
  { step: "accepted", level: 2, description: "Agreed by head office, waiting to be loaded" },
  { step: "loading", level: 3, description: "On a loading order" },
  { step: "delivered", level: 4, description: "Received at the station" },
  { step: "changeRequested", level: 0, description: "Sent back to the station to change a quantity" },
  { step: "rejected", level: 0, description: "Refused by head office" },
  { step: "cancelled", level: 0, description: "Withdrawn before it was decided" },
];

async function main() {
  const say = (line: string) => console.log(`${apply ? "" : "[dry run] "}${line}`);

  const parent = parentCode ? await db.module.findUnique({ where: { code: parentCode } }) : null;
  if (!parent) {
    const tops = await db.module.findMany({ where: { parentId: null }, select: { code: true, name: true } });
    const groups = await db.module.findMany({
      where: { children: { some: {} } }, select: { code: true, name: true }, orderBy: { name: "asc" },
    });
    console.error(`Parent module "${parentCode}" not found. Pass --parent <CODE>. Modules with children:`);
    for (const m of groups) console.error(`  ${m.code.padEnd(45)} ${m.name}`);
    if (!groups.length) for (const m of tops) console.error(`  ${m.code.padEnd(45)} ${m.name}`);
    process.exitCode = 1;
    return;
  }

  let module = await db.module.findUnique({ where: { code: MODULE.code } });
  if (module) {
    say(`module ${MODULE.code} already exists — left where it is`);
  } else {
    const last = await db.module.aggregate({ where: { parentId: parent.id }, _max: { sorting: true } });
    const sorting = (last._max.sorting ?? -1) + 1;
    say(`create module ${MODULE.code} under ${parent.code} (${parent.name}), sorting ${sorting}`);
    if (apply) module = await db.module.create({ data: { ...MODULE, parentId: parent.id, sorting } });
  }

  const existing = await db.permission.findMany({
    where: { code: { in: PERMISSIONS.map((p) => p.code) } }, select: { id: true, code: true },
  });
  for (const permission of PERMISSIONS) {
    if (existing.some((row) => row.code === permission.code)) { say(`permission ${permission.code} exists`); continue; }
    say(`create permission ${permission.code}`);
    if (apply && module) await db.permission.create({ data: { ...permission, moduleId: module.id } });
  }

  const admin = await db.role.findUnique({ where: { name: ADMIN_ROLE } });
  if (!admin) {
    say(`role "${ADMIN_ROLE}" not found — grant the permissions on the Roles page`);
  } else {
    say(`grant all requisitions.* to ${ADMIN_ROLE}`);
    if (apply) {
      const rows = await db.permission.findMany({ where: { code: { startsWith: "requisitions." } }, select: { id: true } });
      await db.rolePermission.createMany({
        data: rows.map((row) => ({ roleId: admin.id, permissionId: row.id })), skipDuplicates: true,
      });
    }
  }

  for (const step of STEPS) {
    say(`requisition step ${step.step} (level ${step.level})`);
    if (apply) {
      await db.requisitionStep.upsert({
        where: { step: step.step },
        update: { level: step.level, description: step.description },
        create: step,
      });
    }
  }

  if (!apply) console.log("\nNothing written. Run again with --apply.");
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => db.$disconnect());
