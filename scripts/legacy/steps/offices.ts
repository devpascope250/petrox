/**
 * Phase 8 — people and access, as the old system arranged them (decided with
 * the user 2026-12-11).
 *
 * In the old system a user's menus came from their OFFICE (tbl_office_features),
 * not from their role: the role only said what kind of user they were. So:
 *
 *   offices       tbl_departments → CompanyDepartment (by code, then name)
 *                 tbl_offices     → CompanyOffice (by code), status kept
 *                 + an office per POS role for staff the old system left with
 *                 none: Pump Attendants, Car Wash, Technicians (under COORDINATOR)
 *   office-roles  one Role per old office that has users or features, named as
 *                 the office (an existing role of that name is reused, e.g. CEO);
 *                 the CLIENT office uses the existing "Client" role, untouched.
 *                 Its permissions: the office's features through
 *                 matches/features.csv — read, create, edit on the page, plus a
 *                 named work action (receive, pay) where the feature is about it;
 *                 never delete or manage. Approvals stay with the approvers
 *                 (phase 6); the old office privileges are only listed.
 *   user-offices  each carried-over user → their old office (or the POS office
 *                 of their role) and that office's role. Old ADMINs keep System
 *                 Administrator. Position (site-bound or not) is not touched.
 *                 Every office offers the roles its people hold.
 *
 * Runs again at any time: it only adds. A user's office or role is changed
 * only while it is still empty or still what the migration gave; permissions
 * are never taken away; nothing set by hand in the new system is undone.
 */
import fs from "node:fs";
import { matchFile, migrationActor, normalizeName, parseCsv, readOld, type IdMap, type Report, type Tx } from "../context.js";

export const FEATURES_FILE = "features";
/** matches/role-grants.csv: what an old role opened on its own (the old station screens), added to the office role of whoever held it. */
export const ROLE_GRANTS_FILE = "role-grants";
const ADMIN_ROLE = 1, CLIENT_ROLE = 7;
const CLIENT_OFFICE_CODE = "CLT";
/** Old POS roles, and the office for those of them the old system left with none. */
const POS_OFFICES: Record<number, { code: string; name: string }> = {
  6: { code: "POS-PA", name: "Pump Attendants" },
  11: { code: "POS-CW", name: "Car Wash" },
  12: { code: "POS-TECH", name: "Technicians" },
};
/**
 * Old roles that keep their own role wherever they sit: administrators, and the
 * POS staff (12 pump attendants sat in the forecourt managers' office — the
 * office's role would give them manager pages).
 */
const KEEP_ROLE = new Set([ADMIN_ROLE, ...Object.keys(POS_OFFICES).map(Number)]);
const LETTERS: Record<string, string> = { r: "read", c: "create", e: "edit" };
const tidy = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** matches/features.csv: old feature id → permission codes. `prefix` = read, create, edit; `prefix:r` read only; `prefix:rce+receive` adds receive. */
export function readFeatureGrants(name = FEATURES_FILE): Map<string, string[]> {
  const file = matchFile(name);
  if (!fs.existsSync(file)) throw new Error(`${file} is missing: it says what each old feature opens in the new system`);
  const [header, ...rows] = parseCsv(fs.readFileSync(file, "utf8"));
  const at = (c: string) => header!.indexOf(c);
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const id = (r[at("old_id")] ?? "").trim();
    if (!id) continue;
    const codes: string[] = [];
    for (const g of (r[at("grants")] ?? "").split(/\s+/).filter(Boolean)) {
      const [prefix, acts = "rce"] = g.split(":");
      const [letters = "", extra = ""] = acts.split("+");
      for (const l of letters) {
        if (!LETTERS[l]) throw new Error(`${file}: feature ${id} has "${g}": use r, c, e then +action`);
        codes.push(`${prefix}.${LETTERS[l]}`);
      }
      for (const x of extra.split(",").filter(Boolean)) codes.push(`${prefix}.${x}`);
    }
    out.set(id, codes);
  }
  return out;
}

const parseIds = (json: string | null): string[] => {
  try { return (JSON.parse(json ?? "[]") as unknown[]).map(String); } catch { return []; }
};

export async function migrateOffices(tx: Tx, ids: IdMap, report: Report) {
  // ── Departments ──
  const departments = await tx.companyDepartment.findMany({ select: { id: true, departmentCode: true, departmentName: true } });
  for (const d of await readOld<{ id: number; name: string; code: string | null; description: string | null; status: string }>(tx,
    "SELECT id, dept_name name, dept_code code, description, status FROM {old}.tbl_departments ORDER BY id")) {
    if (await ids.has("tbl_departments", d.id)) { report.existing(); continue; }
    const code = tidy(d.code).toUpperCase(), name = tidy(d.name);
    const found = departments.find((x) => x.departmentCode.toUpperCase() === code) ?? departments.find((x) => normalizeName(x.departmentName) === normalizeName(name));
    const id = found?.id ?? (await tx.companyDepartment.create({
      data: { departmentCode: code || `OLD-${d.id}`, departmentName: name, description: tidy(d.description), status: d.status === "Active" ? "active" : "inactive" }, select: { id: true },
    })).id;
    await ids.set("tbl_departments", d.id, "CompanyDepartment", id, found ? "matched" : "created");
    if (found) report.matched(); else report.created();
  }
  for (const d of await readOld<{ id: number }>(tx, "SELECT department_id id FROM {old}.tbl_department")) {
    if (!(await ids.has("tbl_department", d.id))) report.skip("tbl_department", d.id, "the old first departments table, replaced by tbl_departments");
  }

  // ── Offices ──
  const depts = await ids.all("tbl_departments");
  const offices = await tx.companyOffice.findMany({ select: { id: true, officeCode: true } });
  for (const o of await readOld<{ id: number; name: string; code: string | null; dep: number | null; status: string }>(tx,
    "SELECT id, office_name name, office_code code, department_id dep, status FROM {old}.tbl_offices ORDER BY id")) {
    if (await ids.has("tbl_offices", o.id)) { report.existing(); continue; }
    const departmentId = depts.get(String(o.dep))?.newId;
    if (!departmentId) { report.reject("tbl_offices", o.id, `${tidy(o.name)}: department ${o.dep} not carried over`); continue; }
    const code = tidy(o.code).toUpperCase() || `OLD-${o.id}`;
    const found = offices.find((x) => x.officeCode.toUpperCase() === code);
    const id = found?.id ?? (await tx.companyOffice.create({
      data: { officeCode: code, officeName: tidy(o.name), departmentId, status: o.status === "Active" ? "active" : "inactive" }, select: { id: true },
    })).id;
    await ids.set("tbl_offices", o.id, "CompanyOffice", id, found ? "matched" : "created");
    if (found) report.matched(); else report.created();
  }

  // ── Offices for the POS staff the old system left with none ──
  const coordinator = await tx.companyDepartment.findFirst({ where: { departmentCode: "CD" }, select: { id: true } });
  if (!coordinator) throw new Error("the COORDINATOR department (CD) is missing: run this step's departments first");
  for (const [role, o] of Object.entries(POS_OFFICES)) {
    if (await ids.has("pos_office", role)) { report.existing(); continue; }
    const found = await tx.companyOffice.findUnique({ where: { officeCode: o.code }, select: { id: true } });
    const id = found?.id ?? (await tx.companyOffice.create({ data: { officeCode: o.code, officeName: o.name, departmentId: coordinator.id }, select: { id: true } })).id;
    await ids.set("pos_office", role, "CompanyOffice", id, found ? "matched" : "created");
    if (found) report.matched(); else report.created();
  }
}

export async function migrateOfficeRoles(tx: Tx, ids: IdMap, report: Report) {
  const grants = readFeatureGrants(), roleGrants = readFeatureGrants(ROLE_GRANTS_FILE);
  const permissions = new Map((await tx.permission.findMany({ select: { id: true, code: true } })).map((p) => [p.code, p.id]));
  for (const [file, map] of [[FEATURES_FILE, grants], [ROLE_GRANTS_FILE, roleGrants]] as const) for (const [id, codes] of map) for (const c of codes) {
    if (!permissions.has(c)) throw new Error(`matches/${file}.csv: ${id} grants ${c}, which is not a permission here (run modules:setup first?)`);
  }
  const offices = await ids.all("tbl_offices");
  const featureName = new Map((await readOld<{ id: number; name: string }>(tx, "SELECT id, feature_name name FROM {old}.tbl_features")).map((f) => [String(f.id), tidy(f.name)]));
  const rows = await readOld<{ id: number; name: string; code: string | null; features: string | null; privileges: string | null; users: number; roles: string | null }>(tx, `
    SELECT o.id, o.office_name name, o.office_code code,
      (SELECT f.features FROM {old}.tbl_office_features f WHERE f.office_id = o.id ORDER BY f.id DESC LIMIT 1) features,
      (SELECT p.privileges FROM {old}.tbl_office_privileges p WHERE p.office_id = o.id ORDER BY p.id DESC LIMIT 1) privileges,
      (SELECT COUNT(*) FROM {old}.tbl_users u WHERE u.office_id = o.id) users,
      (SELECT GROUP_CONCAT(DISTINCT u.role_id) FROM {old}.tbl_users u WHERE u.office_id = o.id AND u.role_id NOT IN (${[...KEEP_ROLE].join(", ")})) roles
    FROM {old}.tbl_offices o ORDER BY o.id`);
  for (const o of rows) {
    const officeId = offices.get(String(o.id))?.newId;
    const features = parseIds(o.features);
    if (!officeId || (!features.length && !Number(o.users))) continue; // nobody, nothing to open: no role needed
    const isClient = tidy(o.code).toUpperCase() === CLIENT_OFFICE_CODE;
    let roleId = await ids.get("office_role", o.id);
    if (!roleId) {
      const name = isClient ? "Client" : tidy(o.name);
      const found = await tx.role.findUnique({ where: { name }, select: { id: true } });
      roleId = found?.id ?? (await tx.role.create({ data: { name }, select: { id: true } })).id;
      await ids.set("office_role", o.id, "Role", roleId, found ? "matched" : "created");
      if (found) report.matched(); else report.created();
    } else report.existing();
    await tx.companyOfficeRole.createMany({ data: [{ officeId, roleId }], skipDuplicates: true });

    if (isClient) {
      // The portal's own rights come with the role (seed); the old client pages added since come from role-grants (old role 7).
      const extra = roleGrants.get(String(CLIENT_ROLE)) ?? [];
      const added = extra.length ? await tx.rolePermission.createMany({ data: extra.map((c) => ({ roleId: roleId!, permissionId: permissions.get(c)! })), skipDuplicates: true }) : { count: 0 };
      report.skips.push({ table: "tbl_office_features", oldId: String(o.id), reason: `NOTE CLIENT office: the Client role keeps what it has${added.count ? `, ${added.count} permission(s) added` : ""}` });
      continue;
    }
    // The office's features, plus what the old roles of the people who get this role opened on their own.
    const heldRoles = (o.roles ?? "").split(",").filter(Boolean);
    const codes = [...new Set([...features.flatMap((f) => grants.get(f) ?? []), ...heldRoles.flatMap((r) => roleGrants.get(r) ?? [])])];
    const unmapped = features.filter((f) => !grants.has(f) || !grants.get(f)!.length).map((f) => featureName.get(f) ?? f);
    if (unmapped.length) report.skips.push({ table: "tbl_office_features", oldId: String(o.id), reason: `NOTE ${tidy(o.name)}: opens nothing new for ${unmapped.join(", ")}` });
    if (codes.length) {
      const added = await tx.rolePermission.createMany({ data: codes.map((c) => ({ roleId: roleId!, permissionId: permissions.get(c)! })), skipDuplicates: true });
      if (added.count) report.skips.push({ table: "tbl_office_features", oldId: String(o.id), reason: `NOTE ${tidy(o.name)}: ${added.count} permission(s) added` });
    } else {
      report.skips.push({ table: "tbl_office_features", oldId: String(o.id), reason: `NOTE ${tidy(o.name)}: no features in the old system — its role has no permissions` });
    }
    if (parseIds(o.privileges).length) {
      report.skips.push({ table: "tbl_office_privileges", oldId: String(o.id), reason: `NOTE ${tidy(o.name)}: approval privileges ${parseIds(o.privileges).join(", ")} — approvers are named on the Approvals page (phase 6)` });
    }
  }
}

export async function migrateUserOffices(tx: Tx, ids: IdMap, report: Report) {
  await migrationActor(tx);
  const [users, offices, officeRoles, oldRoles, posOffices] = await Promise.all([
    ids.all("tbl_users"), ids.all("tbl_offices"), ids.all("office_role"), ids.all("tbl_roles"), ids.all("pos_office"),
  ]);
  const admin = await tx.role.findFirst({ where: { name: "System Administrator" }, select: { id: true } });
  const rows = await readOld<{ id: number; role: number | null; office: number | null; first: string | null; last: string | null }>(tx,
    "SELECT acc_id id, role_id role, office_id office, f_name first, l_name last FROM {old}.tbl_users ORDER BY acc_id");
  for (const u of rows) {
    const userId = users.get(String(u.id))?.newId;
    if (!userId) continue; // not carried over: the users and clients steps say why
    const who = tidy(`${u.first ?? ""} ${u.last ?? ""}`) || `user ${u.id}`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { officeId: true, roleId: true } });
    if (!user) { report.reject("tbl_users", u.id, `${who}: the new user is gone`); continue; }

    // Where they sit: their old office, else the POS office of their role.
    const officeId = (Number(u.office) > 0 ? offices.get(String(u.office))?.newId : undefined) ?? posOffices.get(String(u.role))?.newId ?? null;
    // What they may do: old admins stay administrators, POS staff keep their role; everyone else gets the office's role.
    const roleId = Number(u.role) === ADMIN_ROLE ? admin?.id ?? null
      : KEEP_ROLE.has(Number(u.role)) ? null
      : Number(u.office) > 0 ? officeRoles.get(String(u.office))?.newId ?? null : null;

    const setOffice = await ids.get("user_office", u.id), setRole = await ids.get("user_role", u.id);
    const data: { officeId?: string; roleId?: string } = {};
    if (officeId && user.officeId !== officeId && (user.officeId === null || user.officeId === setOffice)) data.officeId = officeId;
    const firstRole = oldRoles.get(String(u.role))?.newId;
    if (roleId && user.roleId !== roleId && (user.roleId === null || user.roleId === firstRole || user.roleId === setRole)) data.roleId = roleId;
    if (officeId && user.officeId && user.officeId !== officeId && !data.officeId) report.skips.push({ table: "tbl_users", oldId: String(u.id), reason: `NOTE ${who}: office changed in the new system, kept` });
    if (roleId && user.roleId && user.roleId !== roleId && !data.roleId) report.skips.push({ table: "tbl_users", oldId: String(u.id), reason: `NOTE ${who}: role changed in the new system, kept` });
    if (data.officeId || data.roleId) await tx.user.update({ where: { id: userId }, data });

    const finalOffice = data.officeId ?? user.officeId, finalRole = data.roleId ?? user.roleId;
    // Their office offers the role they hold (a user's role must be one their office offers).
    if (finalOffice && finalRole) await tx.companyOfficeRole.createMany({ data: [{ officeId: finalOffice, roleId: finalRole }], skipDuplicates: true });
    if (data.officeId) { if (setOffice) await ids.remap("user_office", u.id, data.officeId, "created"); else await ids.set("user_office", u.id, "CompanyOffice", data.officeId, "created"); }
    if (data.roleId) { if (setRole) await ids.remap("user_role", u.id, data.roleId, "created"); else await ids.set("user_role", u.id, "Role", data.roleId, "created"); }

    if (!finalOffice) report.skip("tbl_users", u.id, `${who}: no office in the old system — place them by hand (old role ${u.role ?? "none"})`);
    else if (data.officeId || data.roleId) report.created();
    else report.existing();
  }
}
