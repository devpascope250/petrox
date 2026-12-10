/**
 * tbl_accounts (how something was paid: CASH, MoMo, CREDIT, a bank account…)
 * → CompanyAccount, reviewed through matches/accounts.csv. Old sales point at
 * these through `pay_mode`.
 *
 *   match   → new_id: an account the new database already has (CASH → CASH)
 *   create  → a new account; its type is guessed from the name (bank, card,
 *             mobile money, transfer) — the note says which, change it in the app
 *   credit  → not a payment: the sale was put on the client's account. In the
 *             new system that is what is left unpaid on a sale (Bay Credits)
 *   skip    → not used since LEGACY_HISTORY_FROM
 *
 * A coupon account can't take a bay sale in the new system, so VOUCHER is
 * suggested as its own account, not as COUPON.
 */
import { CompanyAccountType } from "../../../prisma/generated/prisma/enums.js";
import { HISTORY_FROM, migrationActor, normalizeName, readMatches, readOld, writeMatches, type IdMap, type MatchRow, type Report, type Tx } from "../context.js";

type OldAccount = { acc_id: number; acc_mode: string; flag: number | null; used: bigint | number };

export const ACCOUNTS_FILE = "accounts";
/** What an old account means for the IdMap: `credit` is not an account. */
export const CREDIT = "credit";

const SAME: Record<string, string> = { CASH: "CASH", MOMO: "MOBILE MONEY", "MOBILE MONEY": "MOBILE MONEY" };

function typeOf(name: string): CompanyAccountType {
  const n = normalizeName(name);
  if (/^VISA|CARD|^TPE$/.test(n)) return "card";
  if (/MOMO|MOBILE/.test(n)) return "mobileMoney";
  if (/TRANSFER|VOUCHER|PAY$/.test(n)) return "transfer";
  if (/CASH/.test(n)) return "cash";
  return "bank";
}

async function oldAccounts(tx: Tx) {
  // Used: how many old sales since the history start were paid this way.
  return readOld<OldAccount>(tx, `
    SELECT a.acc_id, a.acc_mode, a.flag, COALESCE(u.n, 0) used
    FROM {old}.tbl_accounts a
    LEFT JOIN (SELECT pay_mode, COUNT(*) n FROM {old}.tbl_transaction
               WHERE status = 1 AND (trans_date >= '${HISTORY_FROM}' OR trans_date IS NULL) GROUP BY pay_mode) u ON u.pay_mode = a.acc_id
    ORDER BY a.acc_id`);
}

export async function suggestAccounts(tx: Tx): Promise<MatchRow[]> {
  const [old, existing] = await Promise.all([oldAccounts(tx), tx.companyAccount.findMany({ select: { id: true, name: true, type: true } })]);
  return old.map((a) => {
    const name = a.acc_mode.trim();
    const used = Number(a.used);
    const base = { old_id: String(a.acc_id), old_name: name, new_id: "", new_name: "", note: `${used} sales since ${HISTORY_FROM}` };
    const key = normalizeName(name);
    if (key === "CREDIT") return { ...base, action: "credit", note: `${base.note}; unpaid, on the client's account` };
    const same = existing.find((e) => normalizeName(e.name) === (SAME[key] ?? key));
    if (same) return { ...base, action: "match", new_id: same.id, new_name: same.name };
    if (!used) return { ...base, action: "skip" };
    return { ...base, action: "create", note: `${base.note}; created as ${typeOf(name)}` };
  });
}

export async function migrateAccounts(tx: Tx, ids: IdMap, report: Report) {
  const matches = readMatches(ACCOUNTS_FILE);
  if (!matches) {
    writeMatches(ACCOUNTS_FILE, await suggestAccounts(tx));
    throw new Error(`Wrote scripts/legacy/matches/${ACCOUNTS_FILE}.csv — check the action column, then run again.`);
  }
  const old = new Map((await oldAccounts(tx)).map((a) => [String(a.acc_id), a]));
  const actor = await migrationActor(tx);
  const table = "tbl_accounts";

  for (const row of matches) {
    const a = old.get(row.old_id);
    if (!a) { report.reject(table, row.old_id, "in the CSV but not in the old database"); continue; }
    if (await ids.has(table, row.old_id)) { report.existing(); continue; }
    if (row.action === "skip") { report.skip(table, row.old_id, row.note || "skipped in accounts.csv"); continue; }
    if (row.action === "central") { report.reject(table, row.old_id, "central is for sites only"); continue; }
    if (row.action === "credit") { await ids.set(table, row.old_id, "credit", CREDIT, "matched"); report.matched(); continue; }
    if (row.action === "match") {
      const target = await tx.companyAccount.findUnique({ where: { id: row.new_id }, select: { id: true } });
      if (!target) { report.reject(table, row.old_id, `new_id ${row.new_id} is not an account`); continue; }
      await ids.set(table, row.old_id, "CompanyAccount", target.id, "matched");
      report.matched();
      continue;
    }
    const made = await tx.companyAccount.create({
      data: { code: `OLD-ACC-${a.acc_id}`, name: a.acc_mode.trim(), type: typeOf(a.acc_mode), createdAtBy: actor.id, status: a.flag === 0 ? "inactive" : "active" },
      select: { id: true },
    });
    await ids.set(table, row.old_id, "CompanyAccount", made.id, "created");
    report.created();
  }
}
