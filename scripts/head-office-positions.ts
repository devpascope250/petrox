/**
 * Moves the staff of head office roles to the `headOffice` position, so they
 * work across every site instead of being refused as site staff without a
 * site. Super administrators and client users are never touched.
 *
 *   pnpm head-office:positions            # lists who would move
 *   pnpm head-office:positions --apply    # moves them
 */
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";
import { HEAD_OFFICE_ROLES } from "./legacy/steps/users.js";
import { normalizeName } from "./legacy/context.js";

const apply = process.argv.includes("--apply");
const db = new PrismaClient();

// ADMIN too: in this system it is a head office role (the old system's ADMIN
// became System Administrator, whose users are super administrators).
const names = [...HEAD_OFFICE_ROLES, "ADMIN"];
const roles = (await db.role.findMany({ select: { id: true, name: true } }))
  .filter((r) => names.includes(normalizeName(r.name)));
const users = await db.user.findMany({
  where: { roleId: { in: roles.map((r) => r.id) }, position: { notIn: ["superAdmin", "headOffice", "clientAdmin", "clientUser"] }, clientId: null },
  select: { id: true, firstName: true, lastName: true, email: true, position: true, isActive: true, role: { select: { name: true } } },
  orderBy: [{ role: { name: "asc" } }, { firstName: "asc" }],
});

for (const u of users) {
  console.log(`${u.isActive ? " " : "x"} ${u.role?.name.padEnd(62)} ${u.position.padEnd(11)} → headOffice  ${u.firstName} ${u.lastName} <${u.email}>`);
}
const missing = names.filter((name) => !roles.some((r) => normalizeName(r.name) === name));
if (missing.length) console.log(`\nroles not found here: ${missing.join(", ")}`);

if (apply && users.length) {
  const { count } = await db.user.updateMany({ where: { id: { in: users.map((u) => u.id) } }, data: { position: "headOffice" } });
  console.log(`\nmoved ${count} users to head office`);
} else {
  console.log(`\n${users.length} users would move (x = inactive)${apply ? "" : "; run with --apply to move them"}`);
}
await db.$disconnect();
