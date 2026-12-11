/**
 * Adds every menu of the seed's MODULE_TREE that this database lacks — for a
 * database that is not seeded (production, whose menus were arranged by hand).
 * Only adds: nothing is moved, renamed or removed.
 *
 * A menu counts as present when the database has its seed id, its code, or —
 * for a page — all its permission codes (production holds some pages under
 * another code, e.g. FEES for the seed's FEE_TYPES). A missing group is created
 * only when something under it is new. A new menu goes last under its parent.
 * Every permission is granted to System Administrator.
 *
 *   pnpm modules:sync            # what it would do
 *   pnpm modules:sync --apply
 */
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";
import { flattenModules, type FlatModule } from "../prisma/seed.js";

const db = new PrismaClient();
const apply = process.argv.includes("--apply");
const ADMIN_ROLE = "System Administrator";

async function main() {
  const say = (line: string) => console.log(`${apply ? "" : "[dry run] "}${line}`);
  const modules = flattenModules();
  const [dbModules, dbPermissions] = await Promise.all([
    db.module.findMany({ select: { id: true, code: true } }),
    db.permission.findMany({ select: { code: true, moduleId: true } }),
  ]);
  const byId = new Map(dbModules.map((m) => [m.id, m.id]));
  const byCode = new Map(dbModules.map((m) => [m.code, m.id]));
  const permissionModule = new Map(dbPermissions.map((p) => [p.code, p.moduleId]));

  // Where each seed menu already is, if anywhere.
  const at = new Map<string, string>();
  for (const m of modules) {
    const found = byId.get(m.id) ?? byCode.get(m.code)
      ?? (m.permissions.length && m.permissions.every((p) => permissionModule.has(p.code)) ? permissionModule.get(m.permissions[0]!.code) : undefined);
    if (found) at.set(m.code, found);
  }
  // What has to be made: missing pages, and the missing groups above them.
  const children = new Map<string, FlatModule[]>();
  for (const m of modules) if (m.parentCode) children.set(m.parentCode, [...(children.get(m.parentCode) ?? []), m]);
  const needed = (m: FlatModule): boolean => !at.has(m.code) && (m.permissions.length > 0 || (children.get(m.code) ?? []).some(needed));

  let made = 0;
  for (const m of modules) {
    if (!needed(m)) continue;
    const parentId = m.parentCode ? at.get(m.parentCode) ?? null : null;
    if (m.parentCode && !parentId) { say(`skip ${m.code}: its parent ${m.parentCode} is not here`); continue; }
    const last = await db.module.aggregate({ where: { parentId }, _max: { sorting: true } });
    const sorting = (last._max.sorting ?? -1) + 1;
    say(`create menu ${m.code} (${m.name}) under ${m.parentCode ?? "the top level"}`);
    if (apply) await db.module.create({ data: { id: m.id, code: m.code, name: m.name, icon: m.icon, sorting, parentId } });
    at.set(m.code, m.id);
    made++;
  }

  // Permissions of every seed page, created where missing, on the menu that holds the page.
  const codes: string[] = [];
  for (const m of modules) for (const p of m.permissions) {
    codes.push(p.code);
    if (permissionModule.has(p.code)) continue;
    const moduleId = at.get(m.code);
    if (!moduleId) continue;
    say(`  create permission ${p.code}`);
    if (apply) await db.permission.create({ data: { ...p, moduleId } });
    permissionModule.set(p.code, moduleId);
  }

  const admin = await db.role.findUnique({ where: { name: ADMIN_ROLE }, select: { id: true } });
  if (admin && apply) {
    const rows = await db.permission.findMany({ where: { code: { in: codes } }, select: { id: true } });
    const added = await db.rolePermission.createMany({ data: rows.map((r) => ({ roleId: admin.id, permissionId: r.id })), skipDuplicates: true });
    if (added.count) say(`grant ${added.count} permission(s) to ${ADMIN_ROLE}`);
  }
  console.log(made ? `${made} menu(s) ${apply ? "added" : "to add"}` : "every menu is here");
  if (!apply && made) console.log("Nothing written. Run again with --apply.");
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => db.$disconnect());
