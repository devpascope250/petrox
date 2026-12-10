/**
 * Adds one branch of the seed's module tree to a database that is not seeded —
 * production, whose modules were arranged by hand and must not be rearranged.
 *
 * Takes the branch from `MODULE_TREE` in prisma/seed.ts, so the codes and
 * permissions are the ones the routes check. Touches nothing else:
 *   - each module in the branch is created if its code is missing, and left
 *     where it is if it exists; the branch's top goes under `--parent`, last
 *     among its siblings, and the rest under their own parent in the branch
 *   - each permission is created if its code is missing
 *   - every one of them is granted to `System Administrator`
 *
 *   pnpm modules:setup --module B2B --parent SUPPLY_CHAIN            # what it would do
 *   pnpm modules:setup --module B2B --parent SUPPLY_CHAIN --apply
 *   pnpm modules:setup --module MODULE_APPROVERS --parent SYSTEM_SETTINGS --move --apply
 *     --move: the module exists elsewhere; put it under --parent (last), with its seed name and icon
 */
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";
import { flattenModules, type FlatModule } from "../prisma/seed.js";

const db = new PrismaClient();

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const move = args.includes("--move");
const valueOf = (flag: string) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const ADMIN_ROLE = "System Administrator";

/** The module and everything under it, parents first. */
function branch(code: string): FlatModule[] {
  const all = flattenModules();
  const codes = new Set([code]);
  const out: FlatModule[] = [];
  for (const module of all) {
    if (module.code === code || (module.parentCode && codes.has(module.parentCode))) {
      codes.add(module.code);
      out.push(module);
    }
  }
  return out;
}

async function main() {
  const say = (line: string) => console.log(`${apply ? "" : "[dry run] "}${line}`);
  const rootCode = valueOf("--module");
  const parentCode = valueOf("--parent");
  const modules = rootCode ? branch(rootCode) : [];
  if (!modules.length) {
    console.error(`Name a module from prisma/seed.ts with --module <CODE>.`);
    process.exitCode = 1;
    return;
  }

  const parent = parentCode ? await db.module.findUnique({ where: { code: parentCode } }) : null;
  if (parentCode && !parent) {
    const groups = await db.module.findMany({
      where: { children: { some: {} } }, select: { code: true, name: true }, orderBy: { name: "asc" },
    });
    console.error(`Parent module "${parentCode}" not found. Modules with children:`);
    for (const m of groups) console.error(`  ${m.code.padEnd(45)} ${m.name}`);
    process.exitCode = 1;
    return;
  }

  // Code → id, for the modules of this branch as they are or will be.
  const ids = new Map<string, string>();
  const permissionCodes: string[] = [];
  for (const module of modules) {
    const existing = await db.module.findUnique({ where: { code: module.code }, select: { id: true } });
    if (existing && move && module.code === rootCode) {
      const last = await db.module.aggregate({ where: { parentId: parent?.id ?? null }, _max: { sorting: true } });
      const sorting = (last._max.sorting ?? -1) + 1;
      say(`move module ${module.code} under ${parent?.code ?? "the top level"}, sorting ${sorting}, named "${module.name}"`);
      ids.set(module.code, existing.id);
      if (apply) await db.module.update({ where: { id: existing.id }, data: { parentId: parent?.id ?? null, sorting, name: module.name, icon: module.icon } });
    } else if (existing) {
      say(`module ${module.code} exists — left where it is`);
      ids.set(module.code, existing.id);
    } else {
      const parentId = module.code === rootCode ? (parent?.id ?? null) : ids.get(module.parentCode!) ?? null;
      const last = await db.module.aggregate({ where: { parentId }, _max: { sorting: true } });
      const sorting = module.code === rootCode ? (last._max.sorting ?? -1) + 1 : module.sorting;
      const under = module.code === rootCode ? (parent?.code ?? "the top level") : module.parentCode;
      say(`create module ${module.code} (${module.name}) under ${under}, sorting ${sorting}`);
      ids.set(module.code, module.id);
      if (apply) {
        await db.module.create({
          data: { id: module.id, code: module.code, name: module.name, icon: module.icon, sorting, parentId },
        });
      }
    }
    for (const permission of module.permissions) {
      permissionCodes.push(permission.code);
      const has = await db.permission.findUnique({ where: { code: permission.code }, select: { id: true } });
      if (has) { say(`  permission ${permission.code} exists`); continue; }
      say(`  create permission ${permission.code}`);
      if (apply) await db.permission.create({ data: { ...permission, moduleId: ids.get(module.code)! } });
    }
  }

  const admin = await db.role.findUnique({ where: { name: ADMIN_ROLE } });
  if (!admin) {
    say(`role "${ADMIN_ROLE}" not found — grant the permissions on the Roles page`);
  } else if (permissionCodes.length) {
    say(`grant ${permissionCodes.length} permissions to ${ADMIN_ROLE}`);
    if (apply) {
      const rows = await db.permission.findMany({ where: { code: { in: permissionCodes } }, select: { id: true } });
      await db.rolePermission.createMany({
        data: rows.map((row) => ({ roleId: admin.id, permissionId: row.id })), skipDuplicates: true,
      });
    }
  }

  if (!apply) console.log("\nNothing written. Run again with --apply.");
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => db.$disconnect());
