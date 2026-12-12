/**
 * tbl_roles → Role (reviewed through matches/roles.csv), then the staff in
 * tbl_users → User. Client logins (role CLIENT) are not staff: they come with
 * their client, in the clients step.
 *
 * What a user keeps:
 *   - the password: old hashes are bcrypt ($2y$), which bcryptjs verifies;
 *     no password in the old system → an unusable one, so they must reset
 *   - the PIN, hashed the new way (HMAC with this server's PIN_HMAC_SECRET)
 *   - the phone, in phoneSchema's shape; one already taken is left empty
 *   - the email they sign in with. The old system signed in by username
 *     (acc_usn), and the new one by email, so the username comes first when
 *     it is an address; then the email column. Either must be valid and
 *     claimed by no other old user. Otherwise a placeholder
 *     `old-user-<id>@legacy.invalid`: sign-in by email needs a real one, so
 *     those are listed in the report to be corrected
 *   matches/user-contacts.csv lists everyone whose email or phone can't be
 *   used, with empty `email` / `phone` columns: what is typed there wins.
 *   - the home site, from the sites step, and access to it (UserSites);
 *     the old central stock is no site, so it gives neither
 * Matched to an existing user by email, then by phone.
 */
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { emailSchema, phoneSchema } from "../../../src/shared/validation/index.js";
import { hashPin } from "../../../src/utils/crypto.js";
import fs from "node:fs";
import { clean, matchFile, normalizeName, parseCsv, readMatches, readOld, writeMatches, type IdMap, type MatchRow, type Report, type Tx } from "../context.js";
import { CENTRAL } from "./sites.js";

type OldRole = { role_id: number; role: string };
type OldUser = {
  acc_id: number; acc_usn: string | null; f_name: string | null; l_name: string | null; email: string | null; mob: string | null;
  acc_pwd: string | null; pin: number | null; role_id: number | null; site_id: number | null; stat: string | null;
};

export const ROLES_FILE = "roles";
const CLIENT_ROLE = 7;
/**
 * Head office roles (directors, finance, ICT…), by their old name as
 * `normalizeName` writes it: they work across every site, so they are
 * `headOffice`, not site staff without a site.
 */
export const HEAD_OFFICE_ROLES = [
  "CEO", "CFOO", "STRATEGIC MANAGEMENT", "COORDINATOR",
  "DIRECTOR OF FINANCE DEPARTMENT", "DEPUTY DIRECTOR OF FINANCE DEPARTMENT",
  "DEPUTY DIRECTOR OF SALES AND MARKETING DEPARTMENT", "DEPUTY OFFICER IN CHARGE OF ICT",
  "DEPUTY OFFICER IN CHARGE OF SALES ACCOUNTS AND CREDITS CONTROL", "LOGISTIC",
  "OPERATION MANAGER", "SAF", "MAIN STOCK MANAGER", "E CARD MANAGER",
];
/** New position from the old role's name; anything else is `others`. */
const POSITION: Record<string, "superAdmin" | "siteManager" | "headOffice"> = {
  ADMIN: "superAdmin", "SITE MANAGER": "siteManager",
  ...Object.fromEntries(HEAD_OFFICE_ROLES.map((name) => [name, "headOffice" as const])),
};
const ROLE_MATCH: Record<string, string> = { ADMIN: "System Administrator" };

export async function suggestRoles(tx: Tx): Promise<MatchRow[]> {
  const [old, existing] = await Promise.all([
    readOld<OldRole>(tx, "SELECT role_id, role FROM {old}.tbl_roles ORDER BY role_id"),
    tx.role.findMany({ select: { id: true, name: true } }),
  ]);
  return old.map((r) => {
    const base = { old_id: String(r.role_id), old_name: r.role.trim(), new_id: "", new_name: "", note: "" };
    if (r.role_id === CLIENT_ROLE) return { ...base, action: "skip", note: "client logins come with their client" };
    const wanted = ROLE_MATCH[normalizeName(r.role)];
    const hit = existing.find((e) => (wanted ? e.name === wanted : normalizeName(e.name) === normalizeName(r.role)));
    if (hit) return { ...base, action: "match", new_id: hit.id, new_name: hit.name, note: wanted ? "admin" : "same name" };
    return { ...base, action: "create", note: "created without permissions: grant them in Roles" };
  });
}

async function migrateRoles(tx: Tx, ids: IdMap, report: Report) {
  const matches = readMatches(ROLES_FILE);
  if (!matches) {
    writeMatches(ROLES_FILE, await suggestRoles(tx));
    throw new Error(`Wrote scripts/legacy/matches/${ROLES_FILE}.csv — check the action column, then run again.`);
  }
  for (const row of matches) {
    if (await ids.has("tbl_roles", row.old_id)) { report.existing(); continue; }
    if (row.action === "skip") { report.skip("tbl_roles", row.old_id, row.note || "skipped in roles.csv"); continue; }
    if (row.action === "match") {
      const target = await tx.role.findUnique({ where: { id: row.new_id }, select: { id: true } });
      if (!target) { report.reject("tbl_roles", row.old_id, `new_id ${row.new_id} is not a role`); continue; }
      await ids.set("tbl_roles", row.old_id, "Role", target.id, "matched");
      report.matched();
      continue;
    }
    if (row.action !== "create") { report.reject("tbl_roles", row.old_id, `action ${row.action} means nothing for a role`); continue; }
    // The name is unique: a role created by hand since the CSV was written is taken, not doubled.
    const role = await tx.role.upsert({ where: { name: row.old_name }, update: {}, create: { name: row.old_name }, select: { id: true } });
    await ids.set("tbl_roles", row.old_id, "Role", role.id, "created");
    report.created();
  }
}

const validEmail = (v: string | null) => {
  const parsed = emailSchema.safeParse(v ?? "");
  return parsed.success ? parsed.data : null;
};
const validPhone = (v: string | null) => {
  if (!clean(v) || !/\d{6,}/.test(v!)) return null;
  const parsed = phoneSchema.safeParse(v);
  return parsed.success ? parsed.data : null;
};

export const CONTACTS_FILE = "user-contacts";

/** Corrections typed into user-contacts.csv: old user id → email / phone. */
function readContacts() {
  const file = matchFile(CONTACTS_FILE);
  if (!fs.existsSync(file)) return new Map<string, { email: string | null; phone: string | null }>();
  const [header, ...lines] = parseCsv(fs.readFileSync(file, "utf8"));
  const at = (c: string) => header.indexOf(c);
  return new Map(lines.map((l) => [l[at("old_id")], { email: clean(l[at("email")]), phone: clean(l[at("phone")]) }]));
}

function writeContacts(rows: Array<{ old_id: string; name: string; role: string; old_email: string; old_phone: string; problem: string }>) {
  const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  const cols = ["old_id", "name", "role", "old_email", "old_phone", "problem", "email", "phone"] as const;
  fs.writeFileSync(matchFile(CONTACTS_FILE), [cols.join(","), ...rows.map((r) => cols.map((c) => q((r as Record<string, string>)[c] ?? "")).join(","))].join("\n") + "\n");
}

export async function migrateUsers(tx: Tx, ids: IdMap, report: Report) {
  await migrateRoles(tx, ids, report);

  const secret = process.env.PIN_HMAC_SECRET;
  if (!secret) throw new Error("PIN_HMAC_SECRET is not set: the PINs could not be hashed the way this server checks them");

  const roles = new Map((await readOld<OldRole>(tx, "SELECT role_id, role FROM {old}.tbl_roles")).map((r) => [r.role_id, normalizeName(r.role)]));
  const users = await readOld<OldUser>(tx, `
    SELECT acc_id, acc_usn, f_name, l_name, email, mob, acc_pwd, pin, role_id, site_id, stat
    FROM {old}.tbl_users WHERE role_id IS NULL OR role_id <> ${CLIENT_ROLE} ORDER BY acc_id`);

  // An address or number shared by several old users goes to none of them: nobody can tell whose it is.
  const count = (values: Array<string | null>) => values.reduce((m, v) => (v ? m.set(v, (m.get(v) ?? 0) + 1) : m), new Map<string, number>());
  // What people typed to sign in comes first: a username that is an address.
  const loginUses = count(users.map((u) => validEmail(u.acc_usn)));
  const ownLogin = (u: OldUser) => {
    const login = validEmail(u.acc_usn);
    return login && loginUses.get(login) === 1 ? login : null;
  };
  // The email column only for those without one, and never an address that is someone else's login.
  const emailUses = count(users.filter((u) => !ownLogin(u)).map((u) => validEmail(u.email)));
  const phoneUses = count(users.map((u) => validPhone(u.mob)));

  const corrections = readContacts();
  const toFix: Parameters<typeof writeContacts>[0] = [];

  for (const u of users) {
    if (await ids.has("tbl_users", u.acc_id)) { report.existing(); continue; }
    if (u.role_id === null) { report.skip("tbl_users", u.acc_id, "no role in the old system"); continue; }
    const roleId = await ids.get("tbl_roles", u.role_id);
    if (!roleId) { report.reject("tbl_users", u.acc_id, `role ${u.role_id} was not migrated (roles.csv)`); continue; }

    const fixed = corrections.get(String(u.acc_id));
    if (fixed?.email && !validEmail(fixed.email)) { report.reject("tbl_users", u.acc_id, `user-contacts.csv: "${fixed.email}" is not an email`); continue; }
    if (fixed?.phone && !validPhone(fixed.phone)) { report.reject("tbl_users", u.acc_id, `user-contacts.csv: "${fixed.phone}" is not a phone`); continue; }
    let email = ownLogin(u);
    let phone = validPhone(u.mob);
    const notes: string[] = [];
    if (!email) {
      email = validEmail(u.email);
      if (!email && u.email) notes.push(`"${u.email}" is not a usable email`);
      if (email && loginUses.has(email)) { notes.push(`email ${email} is another old user's login`); email = null; }
      if (email && emailUses.get(email)! > 1) { notes.push(`email ${email} is shared by ${emailUses.get(email)} old users`); email = null; }
      if (!email && u.acc_usn) notes.push(validEmail(u.acc_usn)
        ? `old login ${u.acc_usn} is shared by ${loginUses.get(validEmail(u.acc_usn)!)} old users`
        : `old login "${u.acc_usn}" is not an email`);
    }
    if (phone && phoneUses.get(phone)! > 1) { notes.push(`phone ${phone} is shared by ${phoneUses.get(phone)} old users`); phone = null; }
    if (notes.length) toFix.push({ old_id: String(u.acc_id), name: `${clean(u.f_name) ?? ""} ${clean(u.l_name) ?? ""}`.trim(), role: roles.get(u.role_id) ?? "", old_email: u.email ?? "", old_phone: u.mob ?? "", problem: notes.join("; ") });
    if (fixed?.email) email = validEmail(fixed.email);
    if (fixed?.phone) phone = validPhone(fixed.phone);
    // A correction is trusted; what's left unfixed stays a note.
    const unresolved = notes.filter((n) => !(fixed?.email && /email/.test(n)) && !(fixed?.phone && /phone/.test(n)));
    notes.length = 0; notes.push(...unresolved);

    // Already in the new system (the people who set it up): keep theirs, just remember who they were.
    const existing = (email && await tx.user.findUnique({ where: { email }, select: { id: true } }))
      || (phone && await tx.user.findUnique({ where: { phone }, select: { id: true } }));
    if (existing) { await ids.set("tbl_users", u.acc_id, "User", existing.id, "matched"); report.matched(); continue; }

    if (!email) email = `old-user-${u.acc_id}@legacy.invalid`;
    if (!u.acc_pwd) notes.push("no password in the old system: must reset");

    const siteMapped = await ids.get("tbl_sites", u.site_id);
    const siteId = siteMapped && siteMapped !== CENTRAL ? siteMapped : null;
    const created = await tx.user.create({
      data: {
        email,
        phone,
        firstName: clean(u.f_name) ?? "-",
        lastName: clean(u.l_name) ?? "-",
        passwordHash: u.acc_pwd?.startsWith("$2") ? u.acc_pwd : await bcrypt.hash(randomBytes(24).toString("hex"), 10),
        pinHash: u.pin !== null ? hashPin(String(u.pin), secret) : null,
        roleId,
        siteId,
        position: POSITION[roles.get(u.role_id) ?? ""] ?? "others",
        isActive: u.stat === "1",
        ...(siteId ? { sites: { create: { siteId } } } : {}),
      },
      select: { id: true },
    });
    await ids.set("tbl_users", u.acc_id, "User", created.id, "created");
    report.created();
    // Created, but someone has to finish it: listed with the skips so it isn't missed.
    if (notes.length) report.skips.push({ table: "tbl_users", oldId: String(u.acc_id), reason: `CREATED, fix: ${notes.join("; ")}` });
  }
  // Written once, so what was typed in is never overwritten.
  if (!fs.existsSync(matchFile(CONTACTS_FILE)) && toFix.length) writeContacts(toFix);
}
