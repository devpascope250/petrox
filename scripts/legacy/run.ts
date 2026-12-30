/**
 * Moves the old system's data (ikwim_ikwi, loaded beside the new database as
 * `ikwim_old`) into the new schema, one step at a time, in dependency order.
 *
 *   pnpm legacy:migrate phase-1              # dry run: does everything, then rolls back
 *   pnpm legacy:migrate phase-1 --apply      # keeps it
 *   pnpm legacy:migrate status               # which phases are applied, what is next
 *   pnpm legacy:migrate sites [--apply]      # one step alone (fixing, re-running)
 *   pnpm legacy:migrate all [--apply]        # every phase, in order
 *
 * Phases follow the relations: the parents first, then what points at them.
 *   phase-1  foundation: sites, suppliers, accounts, users, items, pumps & tanks, clients & cards
 *   phase-2  settings: prices, subsidies, client discounts (RWF per litre)
 *   phase-3  shifts and rota: site shifts (every sale names one), the rota and pumps per day from LEGACY_HISTORY_FROM
 *   phase-4  history from LEGACY_HISTORY_FROM (default 2025-01-01): LubBay receipts, transfers, sales,
 *            ending on the old stock balances (open transfers come as pending)
 *   phase-5  balances: tank dips, old deliveries into tanks, tank levels (from the last dip), wallets, coupons
 *   phase-6  pump index readings (the meter chain continues), card top-ups (card ledgers add up), wallet deposits,
 *            approvers, fuel requisitions, credit sales, client invoices (as the old system had them, unpaid
 *            and small leftovers included), sale pictures, fleet orders, card state
 *   phase-7  station finance: banks, expenses (with limits, budgets, payments), cash reports and skip dates,
 *            attendant losses, card applications
 *   phase-8  people and access: departments and offices, one role per office (its old features →
 *            matches/features.csv), each user in their office with its role. Only adds: safe to re-run
 *   phase-9  payments and services: how bay sales were really paid (tbl_pyt), bay and car wash services,
 *            a forecourt's takings per payment mode (MoMo, Visa, cheque…)
 * A phase runs only once the one before it was applied.
 *
 * Each step runs in one transaction. Every old row ends as created, matched
 * (to a row the new database already had), skipped (on purpose, with a
 * reason) or rejected (with a reason): the report says which, and lists the
 * skips and rejects in scripts/legacy/reports/. Old ids and the new ids they
 * became are kept in `ikwim_old.legacy_id_map`, so a step run twice adds only
 * what's new — run it again just before the switch to pick up the last days.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "../../prisma/generated/prisma/client.js";
import { ensureIdMap, HISTORY_FROM, IdMap, LEGACY_DB, Report, type Tx } from "./context.js";
import { migrateSites } from "./steps/sites.js";
import { migrateSuppliers } from "./steps/suppliers.js";
import { migrateAccounts } from "./steps/accounts.js";
import { migrateUsers } from "./steps/users.js";
import { migrateItems } from "./steps/items.js";
import { migratePrices } from "./steps/prices.js";
import { migrateLubBayHistory, migrateLubBayTopup } from "./steps/lubbay-history.js";
import { migrateFuel } from "./steps/fuel.js";
import { migrateTankDips, migrateTankLevels, migrateTankReceptions } from "./steps/tanks.js";
import { migrateClients } from "./steps/clients.js";
import { migrateWallets } from "./steps/wallets.js";
import { migrateCouponRemainders, migrateCoupons } from "./steps/coupons.js";
import { migratePumpIndexes } from "./steps/pump-indexes.js";
import { migrateCardTopUps, migrateWalletDepositRecords } from "./steps/card-topups.js";
import { migrateApprovers } from "./steps/approvers.js";
import { migrateFuelRequisitions } from "./steps/fuel-requisitions.js";
import { migrateCreditSales } from "./steps/credit-sales.js";
import { migrateClientInvoices } from "./steps/client-invoices.js";
import { migrateSalePictures } from "./steps/sale-pictures.js";
import { migrateFleetOrders } from "./steps/fleet-orders.js";
import { migrateCardState } from "./steps/card-state.js";
import { migrateClientDiscounts } from "./steps/client-discounts.js";
import { migrateOffices, migrateOfficeRoles, migrateUserOffices } from "./steps/offices.js";
import { migrateAttendantLosses, migrateBanks, migrateCardApplications, migrateCashReports, migrateExpenses } from "./steps/station-finance.js";
import { migrateBayServices, migrateSalePayments, migrateStationTakings } from "./steps/old-payments.js";
import { migrateSubsidies } from "./steps/subsidies.js";
import { migrateRota, migrateRotaTopup, migrateShifts } from "./steps/shifts.js";
import { migrateFuelHistory } from "./steps/fuel-history.js";
import { removeItems } from "./steps/remove-items.js";
import { migrateMinStock } from "./steps/min-stock.js";
import { migrateServiceWashers } from "./steps/service-washers.js";
import { migrateDaySignoff } from "./steps/day-signoff.js";
import { migrateStockEvaluations } from "./steps/stock-evaluations.js";
import { migratePumpTests } from "./steps/pump-tests.js";
import { migrateBalancesTopup, migrateOldEdits } from "./steps/topup.js";
import { resetLubBay } from "./steps/lubbay-reset.js";
import { fixUnitFactors } from "./steps/unit-factors.js";
import { linkInvoiceBaySales } from "./steps/invoice-bay-links.js";
import { migrateUnits } from "./steps/units.js";

const STEPS: Array<{ name: string; run: (tx: Tx, ids: IdMap, report: Report) => Promise<void> }> = [
  { name: "sites", run: migrateSites },
  { name: "suppliers", run: migrateSuppliers },
  { name: "accounts", run: migrateAccounts },
  { name: "users", run: migrateUsers },
  { name: "items", run: migrateItems },
  { name: "prices", run: migratePrices },
  { name: "lubbay-history", run: migrateLubBayHistory },
  { name: "fuel", run: migrateFuel },
  { name: "tank-dips", run: migrateTankDips },
  { name: "tank-receptions", run: migrateTankReceptions },
  { name: "tank-levels", run: migrateTankLevels },
  { name: "clients", run: migrateClients },
  { name: "wallets", run: migrateWallets },
  { name: "coupons", run: migrateCoupons },
  { name: "coupon-remainders", run: migrateCouponRemainders },
  { name: "pump-indexes", run: migratePumpIndexes },
  { name: "card-topups", run: migrateCardTopUps },
  { name: "wallet-deposits", run: migrateWalletDepositRecords },
  { name: "approvers", run: migrateApprovers },
  { name: "fuel-requisitions", run: migrateFuelRequisitions },
  { name: "credit-sales", run: migrateCreditSales },
  { name: "client-invoices", run: migrateClientInvoices },
  { name: "sale-pictures", run: migrateSalePictures },
  { name: "fleet-orders", run: migrateFleetOrders },
  { name: "card-state", run: migrateCardState },
  { name: "client-discounts", run: migrateClientDiscounts },
  { name: "banks", run: migrateBanks },
  { name: "expenses", run: migrateExpenses },
  { name: "cash-reports", run: migrateCashReports },
  { name: "attendant-losses", run: migrateAttendantLosses },
  { name: "card-applications", run: migrateCardApplications },
  { name: "offices", run: migrateOffices },
  { name: "office-roles", run: migrateOfficeRoles },
  { name: "user-offices", run: migrateUserOffices },
  { name: "subsidies", run: migrateSubsidies },
  { name: "shifts", run: migrateShifts },
  { name: "rota", run: migrateRota },
  { name: "fuel-history", run: migrateFuelHistory },
  { name: "remove-items", run: removeItems },
  { name: "unit-factors", run: fixUnitFactors },
  { name: "units", run: migrateUnits },
  { name: "sale-payments", run: migrateSalePayments },
  { name: "bay-services", run: migrateBayServices },
  { name: "station-takings", run: migrateStationTakings },
  { name: "min-stock", run: migrateMinStock },
  { name: "service-washers", run: migrateServiceWashers },
  { name: "day-signoff", run: migrateDaySignoff },
  { name: "stock-evaluations", run: migrateStockEvaluations },
  { name: "pump-tests", run: migratePumpTests },
  { name: "invoice-bay-links", run: linkInvoiceBaySales },
  { name: "rota-topup", run: migrateRotaTopup },
  { name: "lubbay-topup", run: migrateLubBayTopup },
  { name: "lubbay-reset", run: resetLubBay },
  { name: "old-edits", run: migrateOldEdits },
  { name: "balances-topup", run: migrateBalancesTopup },
];

const PHASES: Array<{ name: string; title: string; steps: string[] }> = [
  { name: "phase-1", title: "foundation", steps: ["sites", "suppliers", "accounts", "users", "remove-items", "unit-factors", "units", "items", "fuel", "clients"] },
  { name: "phase-2", title: "settings", steps: ["prices", "subsidies", "client-discounts"] },
  // Before any sale: every old sale and index reading names its site shift.
  { name: "phase-3", title: "shifts and rota", steps: ["shifts", "rota"] },
  { name: "phase-4", title: `history from ${HISTORY_FROM}`, steps: ["fuel-history", "lubbay-history"] },
  { name: "phase-5", title: "balances and open documents", steps: ["tank-dips", "tank-receptions", "tank-levels", "wallets", "coupons", "coupon-remainders"] },
  { name: "phase-6", title: "meters and card money", steps: ["pump-indexes", "card-topups", "wallet-deposits", "approvers", "fuel-requisitions", "credit-sales", "client-invoices", "sale-pictures", "fleet-orders", "card-state"] },
  { name: "phase-7", title: "station finance", steps: ["banks", "expenses", "cash-reports", "attendant-losses", "card-applications"] },
  { name: "phase-8", title: "people and access", steps: ["offices", "office-roles", "user-offices"] },
  // Found beside the old day sheets: how bay sales were paid, services, forecourt takings per payment mode.
  { name: "phase-9", title: "payments and services", steps: ["sale-payments", "bay-services", "station-takings"] },
  // The old Main stock report and Out of System pages still missing on 2026-12-16.
  { name: "phase-10", title: "alerts, washers and day sign-off", steps: ["min-stock", "service-washers", "day-signoff", "stock-evaluations", "pump-tests", "invoice-bay-links"] },
];

/**
 * `topup`: a database already built and in use takes what the old system
 * recorded since the last run. Phases 1–10 again (each skips what it carried
 * over), then this one; balances last. Not part of `all`.
 */
const TOPUP = { name: "phase-11", title: "top-up since the last run", steps: ["old-edits", "balances-topup"] };
/**
 * In a top-up the rota reads on where it stopped, in its own phase (sales name the rota).
 * LubBay is REPLACED, not topped up (the user's rule of 2026-12-30): lubbay-reset empties it
 * first, so lubbay-history replays the whole of it, and phases 9–10 build on it again.
 * `lubbay-topup` is kept as a step of its own but no longer runs in a top-up.
 */
const TOPUP_STEPS: Record<string, (steps: string[]) => string[]> = {
  "phase-3": (steps) => [...steps, "rota-topup"],
  "phase-4": (steps) => steps.flatMap((name) => (name === "lubbay-history" ? ["lubbay-reset", name] : [name])),
};
for (const phase of [...PHASES, TOPUP, ...PHASES.filter((p) => TOPUP_STEPS[p.name]).map((p) => ({ name: p.name, steps: TOPUP_STEPS[p.name](p.steps) }))]) for (const name of phase.steps) if (!STEPS.some((s) => s.name === name)) throw new Error(`${phase.name}: no step "${name}"`);

class DryRun extends Error {}

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const wanted = args.find((a) => !a.startsWith("--"));
const phases = wanted === "all" ? PHASES
  : wanted === "topup" ? [...PHASES.map((p) => (TOPUP_STEPS[p.name] ? { ...p, steps: TOPUP_STEPS[p.name](p.steps) } : p)), TOPUP]
  : PHASES.filter((p) => p.name === wanted);
const single = STEPS.filter((s) => s.name === wanted);
if (wanted !== "status" && !phases.length && !single.length) {
  console.error(`Usage: pnpm legacy:migrate <status|all|topup|${PHASES.map((p) => p.name).join("|")}|${STEPS.map((s) => s.name).join("|")}> [--apply]`);
  process.exit(1);
}

const db = new PrismaClient();
const reportDir = path.join(path.dirname(new URL(import.meta.url).pathname), "reports");

const mapSize = async () =>
  Number((await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT COUNT(*) n FROM \`${LEGACY_DB}\`.legacy_id_map`))[0].n);

async function main() {
  const [schema] = await db.$queryRawUnsafe<{ n: bigint }[]>(
    "SELECT COUNT(*) n FROM information_schema.schemata WHERE schema_name = ?", LEGACY_DB);
  if (!Number(schema.n)) throw new Error(`The old database "${LEGACY_DB}" is not on this server — load the ikwim_ikwi dump into it first`);
  await ensureIdMap(db);
  const applied = new Map((await db.$queryRawUnsafe<{ phase: string; applied_at: Date; history_from: Date }[]>(
    `SELECT phase, applied_at, history_from FROM \`${LEGACY_DB}\`.legacy_phase_log`)).map((r) => [r.phase, r]));

  if (wanted === "status") {
    console.log(`old: ${LEGACY_DB} · history from ${HISTORY_FROM}\n`);
    for (const phase of PHASES) {
      const done = applied.get(phase.name);
      console.log(`${done ? "✓" : "·"} ${phase.name}  ${phase.title.padEnd(30)} ${done ? `applied ${done.applied_at.toISOString().slice(0, 16).replace("T", " ")}` : "not applied"}`
        + `  [${phase.steps.join(", ") || "no steps yet"}]`);
    }
    const next = PHASES.find((p) => !applied.has(p.name));
    console.log(next ? `\nnext: pnpm legacy:migrate ${next.name}` : "\nevery phase is applied");
    return;
  }

  if (wanted === "topup") {
    // Built means the history is in; a later phase still missing (new since that build) runs now, in order.
    const missing = PHASES.slice(0, 4).filter((p) => !applied.has(p.name)).map((p) => p.name);
    if (missing.length) throw new Error(`a top-up is for a database already built: ${missing.join(", ")} not applied`);
  }
  console.log(`${apply ? "APPLY" : "DRY RUN (rolled back)"} · old: ${LEGACY_DB} · history from ${HISTORY_FROM}\n`);
  for (const phase of phases) {
    // A phase builds on the one before: it never runs first (a dry run of `all` still shows each).
    const before = wanted === "topup" ? undefined : PHASES[PHASES.indexOf(phase) - 1];
    if (before && !applied.has(before.name) && !(wanted === "all" && apply)) {
      if (wanted === "all") { console.log(`· ${phase.name} waits for ${before.name} (a dry run of all stops here)`); break; }
      throw new Error(`${phase.name} needs ${before.name} applied first: pnpm legacy:migrate ${before.name} --apply`);
    }
    if (!phase.steps.length) {
      // Marking an empty phase applied would let the next one load balances with nothing under them.
      console.log(`· ${phase.name} (${phase.title}) has no steps yet: stopping here`);
      break;
    }
    console.log(`── ${phase.name}: ${phase.title}`);
    const ok = await runSteps(STEPS.filter((s) => phase.steps.includes(s.name)).sort((a, b) => phase.steps.indexOf(a.name) - phase.steps.indexOf(b.name)));
    if (!ok) return;
    if (apply) {
      await db.$executeRawUnsafe(`REPLACE INTO \`${LEGACY_DB}\`.legacy_phase_log (phase, history_from) VALUES (?, ?)`, phase.name, HISTORY_FROM);
      applied.set(phase.name, { phase: phase.name, applied_at: new Date(), history_from: new Date(HISTORY_FROM) });
    }
  }
  if (single.length) await runSteps(single);
  // A database built from scratch holds the old balances as they are now: a later top-up moves from there.
  if (wanted === "all" && apply && PHASES.every((p) => applied.has(p.name))) {
    await db.$executeRawUnsafe(`DELETE FROM \`${LEGACY_DB}\`.legacy_prev_cards`);
    await db.$executeRawUnsafe(`INSERT INTO \`${LEGACY_DB}\`.legacy_prev_cards (card_id, balance) SELECT card_id, COALESCE(balance, 0) FROM \`${LEGACY_DB}\`.tbl_cards`);
    await db.$executeRawUnsafe(`DELETE FROM \`${LEGACY_DB}\`.legacy_prev_advances`);
    await db.$executeRawUnsafe(`INSERT INTO \`${LEGACY_DB}\`.legacy_prev_advances (id, remaining) SELECT id, COALESCE(remaining_amount, 0) FROM \`${LEGACY_DB}\`.tbl_client_advance_detail`);
    // …and the top-up's own marks start here (see steps/topup.ts).
    const mark = `REPLACE INTO \`${LEGACY_DB}\`.legacy_id_map (old_table, old_id, new_table, new_id, action) VALUES ('watermark:topup', ?, 'watermark', ?, 'created')`;
    const [{ at, top }] = await db.$queryRawUnsafe<{ at: string; top: bigint | null }[]>(
      "SELECT DATE_FORMAT(NOW(3), '%Y-%m-%d %H:%i:%s.%f') at, (SELECT MAX(id) FROM CardCopyTransaction) top");
    // Edits: from the last change the dump holds.
    const [{ edited }] = await db.$queryRawUnsafe<{ edited: string | null }[]>(
      `SELECT DATE_FORMAT(MAX(updatedAt), '%Y-%m-%d %H:%i:%s') edited FROM \`${LEGACY_DB}\`.tbl_transaction`);
    await db.$executeRawUnsafe(mark, "balances", at);
    await db.$executeRawUnsafe(mark, "edits", edited ?? at.slice(0, 19));
    await db.$executeRawUnsafe(mark, "card-ledger", String(top ?? 0));
    console.log("old card balances and advances noted for the next top-up");
  }
}

/** Each step in its own transaction; false when one failed (the rest are not run). */
/** One step's line, and its report file when it skipped or rejected anything. */
function show(report: Report) {
  const c = report.counts;
  console.log(`✓ ${report.step.padEnd(12)} created ${c.created} · matched ${c.matched} · already done ${c.existing} · skipped ${c.skipped} · rejected ${c.rejected}`);
  if (report.skips.length || report.rejects.length) {
    fs.mkdirSync(reportDir, { recursive: true });
    const file = path.join(reportDir, `${report.step}.json`);
    fs.writeFileSync(file, JSON.stringify({ skipped: report.skips, rejected: report.rejects }, null, 2));
    console.log(`  details: ${path.relative(process.cwd(), file)}`);
  }
}

/**
 * Applying: each step is its own transaction, kept when it succeeds.
 * A dry run: every step of the phase in ONE transaction, rolled back at the end,
 * so a later step sees what an earlier one would have written (the rota needs
 * the site shifts the step before it maps).
 */
async function runSteps(steps: typeof STEPS) {
  const mapBefore = await mapSize();
  if (!apply) {
    let failed: string | null = null;
    try {
      await db.$transaction(async (tx) => {
        for (const step of steps) {
          const report = new Report(step.name);
          try {
            await step.run(tx, new IdMap(tx), report);
          } catch (error) {
            failed = `${step.name}: ${(error as Error).message || String(error)}`;
            if (!(error as Error).message) console.error(error);
            throw error;
          }
          show(report);
        }
        throw new DryRun();
      }, { timeout: 30 * 60 * 1000, maxWait: 60 * 1000 });
    } catch (error) {
      if (!(error instanceof DryRun)) {
        console.error(`✗ ${failed ?? (error as Error).message}`);
        process.exitCode = 1;
        return false;
      }
    }
    // A dry run must leave nothing behind; if it did, something committed mid-step.
    if ((await mapSize()) !== mapBefore) throw new Error("the dry run left rows behind — a statement in it commits (DDL?). Stopping.");
    return true;
  }
  for (const step of steps) {
    const report = new Report(step.name);
    try {
      await db.$transaction(async (tx) => {
        await step.run(tx, new IdMap(tx), report);
      }, { timeout: 30 * 60 * 1000, maxWait: 60 * 1000 });
    } catch (error) {
      console.error(`✗ ${step.name}: ${(error as Error).message}`);
      process.exitCode = 1;
      return false;
    }
    show(report);
  }
  return true;
}

main()
  .catch((error) => { console.error(`✗ ${(error as Error).message}`); process.exitCode = 1; })
  .finally(() => db.$disconnect());
