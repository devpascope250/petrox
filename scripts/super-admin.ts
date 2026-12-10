/**
 * Gives one existing user full access: everything a super administrator can do.
 *
 *   pnpm admin:grant --email info@itec.rw            # what it would do
 *   pnpm admin:grant --email info@itec.rw --apply
 *
 * Full access is three things in this app, and the script sets all three:
 *   - the role `System Administrator`, which holds every permission: any the
 *     role is missing (a module added since) is granted to it — the same rule
 *     as the seed and modules:setup, so every administrator gets it too
 *   - position `superAdmin`, which lifts the site limits in the services; the
 *     home site and site list are cleared, so no site is "theirs"
 *   - an approver row (ModuleApprover) for every approval type: holding the
 *     permission lets a person raise a document, only that row lets them approve
 * and the account is made active.
 *
 * It does not create the user (the old-system migration or the Users page
 * does, with their password), and does not touch Authorizers: those are the
 * signing levels of loading orders and B2B orders, and adding a role there
 * changes who must sign every order. Run again any time: it only adds what is missing.
 */
import { APPROVAL_STEPS } from "../src/modules/approvals/approvals.js";
import "dotenv/config";
import { PrismaClient } from "../prisma/generated/prisma/client.js";
import { ApprovalType } from "../prisma/generated/prisma/enums.js";

const ADMIN_ROLE = "System Administrator";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const at = args.indexOf("--email");
const email = at === -1 ? undefined : args[at + 1]?.trim().toLowerCase();
if (!email) {
  console.error("Usage: pnpm admin:grant --email <address> [--apply]");
  process.exit(1);
}

class DryRun extends Error {}
const db = new PrismaClient();

async function main() {
  try {
    await db.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { email },
        select: {
          id: true, isActive: true, position: true, siteId: true, officeId: true, clientId: true,
          role: { select: { name: true } },
          sites: { select: { id: true } },
        },
      });
      if (!user) throw new Error(`No user has the email ${email}: create them first (migration or the Users page)`);
      if (user.clientId) throw new Error(`${email} is a client's login, not staff: it cannot be made an administrator`);

      const role = await tx.role.findUnique({ where: { name: ADMIN_ROLE }, select: { id: true } })
        ?? await tx.role.create({ data: { name: ADMIN_ROLE, isFixed: true }, select: { id: true } });

      // 1. The role holds every permission.
      const held = new Set((await tx.rolePermission.findMany({ where: { roleId: role.id }, select: { permissionId: true } })).map((p) => p.permissionId));
      const missing = (await tx.permission.findMany({ select: { id: true, code: true } })).filter((p) => !held.has(p.id));
      if (missing.length) await tx.rolePermission.createMany({ data: missing.map((p) => ({ roleId: role.id, permissionId: p.id })), skipDuplicates: true });
      console.log(`role ${ADMIN_ROLE}: ${held.size} permissions held, ${missing.length} added${missing.length ? ` (${missing.map((p) => p.code).join(", ")})` : ""}`);

      // 2. The user: that role, super administrator, no site of their own, active.
      await tx.user.update({ where: { id: user.id }, data: { roleId: role.id, position: "superAdmin", isActive: true, siteId: null } });
      if (user.sites.length) await tx.userSites.deleteMany({ where: { userId: user.id } });
      console.log(`user ${email}: role ${user.role?.name ?? "none"} → ${ADMIN_ROLE}, position ${user.position} → superAdmin, `
        + `${user.isActive ? "active" : "inactive → active"}, home site ${user.siteId ? "cleared" : "none"}, ${user.sites.length} site link(s) removed`);

      // The office must offer the role (an office offering nothing offers every role).
      if (user.officeId) {
        const offers = await tx.companyOfficeRole.findMany({ where: { officeId: user.officeId }, select: { roleId: true } });
        if (offers.length && !offers.some((o) => o.roleId === role.id)) {
          console.warn(`  note: their office does not offer ${ADMIN_ROLE}; add it to the office or editing this user will be refused`);
        }
      }

      // 3. Approver of every step of every approval type.
      for (const type of Object.values(ApprovalType)) {
        for (let step = 1; step <= APPROVAL_STEPS[type].length; step++) {
          await tx.moduleApprover.upsert({
            where: { userId_type_step: { userId: user.id, type, step } },
            create: { userId: user.id, type, step },
            update: { status: "active" },
          });
        }
      }
      console.log(`approver of every step of: ${Object.values(ApprovalType).join(", ")}`);

      if (!apply) throw new DryRun();
    });
    console.log("\nApplied.");
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
    console.log("\nDry run: nothing was changed. Add --apply to keep it.");
  }
}

main()
  .catch((error) => { console.error(`✗ ${(error as Error).message}`); process.exitCode = 1; })
  .finally(() => db.$disconnect());
