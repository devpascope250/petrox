/**
 * Card top-ups (phase 6): the money clients put on their cards, so a card's
 * ledger shows what came in as well as what was spent.
 *
 *   tbl_card_payment, approved (status 1), on a card  → CardCopyTransaction DEPOSIT IN
 *     on the card's main assignment, at the time it was recorded; amount = what was
 *     credited; reference = reference_no; note = account, bank document, slip,
 *     what was paid when it differs, who approved.
 *   approved with no card     → listed: the money went to the client, not to a card
 *   waiting (status 0)        → listed: nothing was credited; finish it in the old
 *                               system before the export, or enter it in the new app
 *   rejected (status 2)       → listed with the reason
 *
 * Then each card's ledger is put on its balance. Phase 1 wrote the whole balance
 * as one opening ADJUSTMENT; with the payments (phase 4) and these top-ups in,
 * that opening becomes balance − recorded history, dated just before the history
 * starts (LEGACY_HISTORY_FROM). The card's balance is never changed: it is what
 * the old system holds, and the ledger now adds up to it.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { HISTORY_FROM, clean, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const KIGALI_HOURS = 2;
const utc = (d: Date) => new Date(d.getTime() - KIGALI_HOURS * 3600_000);
const D = (n: unknown) => new Prisma.Decimal((n as string | number | null) ?? 0);

/**
 * `payment` is what was paid when it differs from what was credited — except
 * that on 117 old rows it holds an account number (14, 16, 18, 23) instead,
 * never an amount: those are not a difference. Only an amount of 100 or more counts.
 */
const paidDiffers = (payment: unknown, amount: unknown) =>
  payment !== null && payment !== undefined && Number(payment) >= 100 && Number(payment) !== Number(amount);

export async function migrateCardTopUps(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_card_payment";
  const actor = await migrationActor(tx);
  const rows = await readOld<{
    pyt_id: number; clientId: number | null; card_id: number | null; amount: number; payment: number | null; paid_type: number | null;
    acc_mode: string | null; payment_slip: string | null; reference_no: string | null; document_ref: string | null;
    date_created: Date | null; payment_date: Date | null; status: number; reject_reason: string | null;
    a1: string | null; a2: string | null; a3: string | null;
  }>(tx, `
    SELECT p.pyt_id, p.clientId, p.card_id, p.amount, p.payment, p.paid_type, a.acc_mode, p.payment_slip, p.reference_no, p.document_ref,
           p.date_created, p.payment_date, p.status, p.reject_reason,
           TRIM(CONCAT_WS(' ', u1.f_name, u1.l_name)) a1, TRIM(CONCAT_WS(' ', u2.f_name, u2.l_name)) a2, TRIM(CONCAT_WS(' ', u3.f_name, u3.l_name)) a3
    FROM {old}.tbl_card_payment p
    LEFT JOIN {old}.tbl_accounts a ON a.acc_id = p.paid_type
    LEFT JOIN {old}.tbl_users u1 ON u1.acc_id = p.Primary_Approval_by
    LEFT JOIN {old}.tbl_users u2 ON u2.acc_id = p.Secondary_Approval_by
    LEFT JOIN {old}.tbl_users u3 ON u3.acc_id = p.Final_Approval_by
    ORDER BY p.pyt_id`);

  const mainOf = new Map<string, bigint | null>();
  const assignmentOf = async (cardId: string) => {
    if (!mainOf.has(cardId)) {
      const a = await tx.cardCopy.findFirst({
        where: { cardId: BigInt(cardId) }, orderBy: [{ status: "desc" }, { cardCopyId: { sort: "asc", nulls: "first" } }, { id: "asc" }], select: { id: true },
      });
      mainOf.set(cardId, a?.id ?? null);
    }
    return mainOf.get(cardId)!;
  };

  for (const r of rows) {
    if (await ids.has(table, r.pyt_id)) { report.existing(); continue; }
    const what = `${r.amount} for client ${r.clientId}${r.reference_no ? ` (${r.reference_no})` : ""}`;
    if (r.status === 0) { report.skip(table, r.pyt_id, `${what}: waiting for approval in the old system, nothing credited — finish it there before the export, or enter it in the new app`); continue; }
    if (r.status === 2) { report.skip(table, r.pyt_id, `${what}: rejected${clean(r.reject_reason) ? ` — ${clean(r.reject_reason)}` : ""}`); continue; }
    if (r.status !== 1) { report.reject(table, r.pyt_id, `${what}: status ${r.status} is not known`); continue; }
    if (!r.card_id) { report.skip(table, r.pyt_id, `${what}: approved with no card — the money went to the client, not to a card`); continue; }
    const cardId = await ids.get("tbl_cards", r.card_id);
    if (!cardId) { report.reject(table, r.pyt_id, `${what}: card ${r.card_id} was not carried over`); continue; }
    const assignment = await assignmentOf(cardId);
    if (!assignment) {
      const card = await tx.card.findUnique({ where: { id: BigInt(cardId) }, select: { balance: true } });
      report.skip(table, r.pyt_id, `${what}: card ${r.card_id} was never given to a client in the old system (balance ${card?.balance ?? "?"}), so there is no card ledger to put it on`);
      continue;
    }
    const amount = D(r.amount).toDecimalPlaces(2);
    if (amount.lessThanOrEqualTo(0)) { report.skip(table, r.pyt_id, `${what}: nothing credited`); continue; }
    const approvers = [r.a1, r.a2, r.a3].filter((n) => n);
    const note = [
      r.acc_mode ? `account: ${clean(r.acc_mode)}` : r.paid_type ? `account ${r.paid_type}` : null,
      clean(r.document_ref) ? `document: ${clean(r.document_ref)}` : null,
      clean(r.payment_slip) ? `slip: ${clean(r.payment_slip)}` : null,
      paidDiffers(r.payment, r.amount) ? `paid ${r.payment}, credited ${r.amount}` : null,
      r.payment_date ? `paid on ${r.payment_date.toISOString().slice(0, 10)}` : null,
      approvers.length ? `approved by ${approvers.join(", ")}` : null,
      `old top-up ${r.pyt_id}`,
    ].filter(Boolean).join(" · ");
    const row = await tx.cardCopyTransaction.create({
      data: {
        carfdCopyId: assignment, type: "DEPOSIT", direction: "IN", amount, reference: clean(r.reference_no)?.slice(0, 191) ?? null, note,
        createdById: actor.id, createdAt: r.date_created ? utc(r.date_created) : r.payment_date ?? new Date(),
      },
      select: { id: true },
    });
    await ids.set(table, r.pyt_id, "CardCopyTransaction", row.id.toString(), "created");
    report.created();
  }

  await rebaseCardLedgers(tx, ids, report, actor.id);
}

/** Each card's opening ADJUSTMENT = balance − everything else on its ledger, dated before the history. */
async function rebaseCardLedgers(tx: Tx, ids: IdMap, report: Report, actorId: string) {
  if (await ids.has("card_ledger", "done")) return;
  const openingAt = new Date(Date.parse(`${HISTORY_FROM}T00:00:00Z`) - KIGALI_HOURS * 3600_000 - 1);
  const cards = await readOld<{ card_id: number }>(tx, "SELECT card_id FROM {old}.tbl_cards ORDER BY card_id");
  let rebased = 0;
  for (const { card_id } of cards) {
    const cardId = await ids.get("tbl_cards", card_id);
    if (!cardId) continue;
    const card = await tx.card.findUnique({ where: { id: BigInt(cardId) }, select: { balance: true } });
    if (!card) continue;
    const openingId = await ids.get("card_opening", `balance:${card_id}`);
    const sums = await tx.cardCopyTransaction.groupBy({
      by: ["direction"], _sum: { amount: true },
      where: { cardCopy: { cardId: BigInt(cardId) }, ...(openingId ? { id: { not: BigInt(openingId) } } : {}) },
    });
    const history = sums.reduce((n, s) => (s.direction === "IN" ? n.plus(s._sum.amount ?? 0) : n.minus(s._sum.amount ?? 0)), D(0));
    const opening = card.balance.minus(history);
    const data = {
      type: "ADJUSTMENT" as const, direction: opening.isNegative() ? ("OUT" as const) : ("IN" as const), amount: opening.abs(), createdAt: openingAt,
      note: `Opening at ${HISTORY_FROM}: old balance ${card.balance} − recorded history since then (${history})`,
    };
    if (openingId) {
      await tx.cardCopyTransaction.update({ where: { id: BigInt(openingId) }, data });
    } else if (!opening.isZero()) {
      const assignment = await tx.cardCopy.findFirst({
        where: { cardId: BigInt(cardId) }, orderBy: [{ status: "desc" }, { cardCopyId: { sort: "asc", nulls: "first" } }, { id: "asc" }], select: { id: true },
      });
      if (!assignment) { report.skips.push({ table: "tbl_cards", oldId: String(card_id), reason: `opening ${opening} not written: the card has no assignment` }); continue; }
      const row = await tx.cardCopyTransaction.create({ data: { ...data, carfdCopyId: assignment.id, createdById: actorId }, select: { id: true } });
      await ids.set("card_opening", `balance:${card_id}`, "CardCopyTransaction", row.id.toString(), "created");
    } else continue;
    rebased++;
    if (opening.isNegative()) {
      report.skips.push({ table: "tbl_cards", oldId: String(card_id), reason: `NOTE opening at ${HISTORY_FROM} is ${opening}: the recorded history spends more than came in (balance ${card.balance})` });
    }
  }
  await ids.set("card_ledger", "done", "Card", "*", "created");
  report.skips.push({ table: "tbl_cards", oldId: "*", reason: `NOTE ${rebased} card ledgers set so they add up to the card's balance` });
}

/**
 * Every old top-up as a Wallet Deposit record (phase 6, after card-topups), so the
 * Wallet Deposits page shows the old ones as they were, with their approvals:
 *
 *   status 1 → approved, linked to the card DEPOSIT written by card-topups (or,
 *              with no card, credited to the client in the old system: already in
 *              the wallet's migrated balance)
 *   status 0 → pending, at the step it reached: it carries on in the new app and
 *              is credited to the client's wallet when its Final approval is signed
 *              there; one meant for a card says so, to be moved on from the wallet
 *   status 2 → rejected, at the step after the last one signed
 *
 * A step's decision is written when the old system named who signed it; the
 * time is when they used the emailed link (tbl_approval_tokens_used), else when
 * the top-up was recorded. 26,627 old top-ups predate the three approvals and
 * carry none. Nothing is credited here.
 */
export async function migrateWalletDepositRecords(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_card_payment";
  const key = "wallet_deposit";
  const actor = await migrationActor(tx);
  const rows = await readOld<{
    pyt_id: number; clientId: number | null; card_id: number | null; amount: string; payment: string | null; paid_type: number | null;
    acc_mode: string | null; account_table: string | null; account_id: string | null; payment_slip: string | null; reference_no: string | null;
    document_ref: string | null; posted_by: number | null; date_created: Date | null; payment_date: Date | null; status: number;
    p: number | null; s: number | null; f: number | null; pf: number; sf: number; ff: number;
    rejected_by: number | null; rejected_at: Date | null; reject_reason: string | null;
  }>(tx, `
    SELECT p.pyt_id, p.clientId, p.card_id, CAST(p.amount AS CHAR) amount, CAST(p.payment AS CHAR) payment, p.paid_type, a.acc_mode,
           m.new_table account_table, m.new_id account_id, p.payment_slip, p.reference_no, p.document_ref, p.posted_by,
           p.date_created, p.payment_date, p.status,
           p.Primary_Approval_by p, p.Secondary_Approval_by s, p.Final_Approval_by f,
           COALESCE(p.Primary_Approval, 0) pf, COALESCE(p.Secondary_Approval, 0) sf, COALESCE(p.Final_Approval, 0) ff,
           p.rejected_by, p.rejected_at, p.reject_reason
    FROM {old}.tbl_card_payment p
    LEFT JOIN {old}.tbl_accounts a ON a.acc_id = p.paid_type
    LEFT JOIN {old}.legacy_id_map m ON m.old_table = 'tbl_accounts' AND m.old_id = p.paid_type
    ORDER BY p.pyt_id`);
  const tokens = new Map<string, { used_at: Date; user_id: number }>();
  for (const t of await readOld<{ payment_id: number; approval_type: string; used_at: Date; user_id: number }>(tx,
    "SELECT payment_id, approval_type, used_at, user_id FROM {old}.tbl_approval_tokens_used")) {
    tokens.set(`${t.payment_id}|${t.approval_type}`, t);
  }
  const userOf = async (old: number | null) => (old && old > 0 ? ids.get("tbl_users", old) : null);
  const STEP_KEYS = ["primary", "secondary", "final"] as const;

  for (const r of rows) {
    if (await ids.has(key, r.pyt_id)) { report.existing(); continue; }
    const cardId = r.card_id ? await ids.get("tbl_cards", r.card_id) : null;
    if (r.card_id && !cardId) { report.reject(table, r.pyt_id, `${r.amount}: card ${r.card_id} was not carried over`); continue; }
    let clientId = r.clientId ? await ids.get("tbl_clients", r.clientId) : null;
    let clientGone: string | null = null;
    // A client deleted in the old system: the top-up stays with the card, under whoever holds it now.
    if (!clientId && cardId) {
      const holder = await tx.cardCopy.findFirst({
        where: { cardId: BigInt(cardId) }, orderBy: [{ status: "desc" }, { id: "asc" }], select: { clientId: true },
      });
      clientId = holder?.clientId ?? null;
      clientGone = `old client ${r.clientId} was deleted in the old system; shown under the card's client`;
    }
    if (!clientId) { report.reject(table, r.pyt_id, `${r.amount}${r.card_id ? ` on card ${r.card_id}` : ""}: client ${r.clientId} was deleted in the old system and no card holder to show it under`); continue; }
    if (![0, 1, 2].includes(r.status)) { report.reject(table, r.pyt_id, `${r.amount}: status ${r.status} is not known`); continue; }

    // The steps signed, in order: a flag set (with or without a name), up to the first one not set.
    const flags = [r.pf, r.sf, r.ff];
    const signers = [r.p, r.s, r.f];
    let signed = 0;
    while (signed < 3 && Number(flags[signed]) === 1) signed++;
    const status = r.status === 1 ? "approved" : r.status === 0 ? "pending" : "rejected";
    const approvalStep = status === "approved" ? 3 : status === "pending" ? Math.min(signed, 2) : Math.min(signed, 2);
    const recordedAt = r.date_created ? utc(r.date_created) : r.payment_date ?? new Date();
    const createdBy = (await userOf(r.posted_by)) ?? actor.id;
    const accountId = r.account_table === "CompanyAccount" ? r.account_id : null;
    const cardTx = status === "approved" && cardId ? await ids.get(table, r.pyt_id) : null;
    const note = [
      clientGone,
      status === "pending" && cardId ? `meant for card ${r.card_id}: once approved it is on the wallet; move it to the card from there` : null,
      !accountId && (r.acc_mode || r.paid_type) ? `paid into ${clean(r.acc_mode) ?? `account ${r.paid_type}`} (not an account in the new app)` : null,
      clean(r.payment_slip) ? `old slip file: ${clean(r.payment_slip)}` : null,
      status === "approved" && !cardId ? "credited to the client in the old system; already in the wallet's migrated balance" : null,
      status === "approved" && cardId && !cardTx ? "approved in the old system; not on the card's ledger (see the card-topups report)" : null,
      status === "approved" && signed === 3 && signers.some((u) => !u) ? "some approvers were not recorded by the old system" : null,
      status === "approved" && signed < 3 ? "approved before the old system kept its three approvals" : null,
      `old top-up ${r.pyt_id}`,
    ].filter(Boolean).join(" · ");

    const topUp = await tx.walletDeposit.create({
      data: {
        depositNo: `OLD-TU-${r.pyt_id}`, clientId, cardId: cardId ? BigInt(cardId) : null, amount: D(r.amount).toDecimalPlaces(2),
        paidAmount: paidDiffers(r.payment, r.amount) ? D(r.payment!).toDecimalPlaces(2) : null,
        accountId, reference: clean(r.reference_no)?.slice(0, 191) ?? null, documentRef: clean(r.document_ref)?.slice(0, 191) ?? null,
        paidOn: new Date(`${(r.payment_date ?? recordedAt).toISOString().slice(0, 10)}T00:00:00Z`), note, status, approvalStep,
        decidedAt: status === "pending" ? null : status === "rejected" && r.rejected_at ? utc(r.rejected_at) : recordedAt,
        closeReason: status === "rejected" ? clean(r.reject_reason) ?? "rejected in the old system" : null,
        cardTransactionId: cardTx ? BigInt(cardTx) : null, createdBy, createdAt: recordedAt,
      },
      select: { id: true },
    });

    const decisions: Array<{ step: number; userId: string; decision: "approved" | "rejected"; comment: string | null; viaEmail: boolean; at: Date }> = [];
    for (let i = 0; i < Math.min(signed, status === "pending" ? 2 : 3); i++) {
      const token = tokens.get(`${r.pyt_id}|${STEP_KEYS[i]}`);
      const userId = await userOf(signers[i]) ?? (token ? await userOf(token.user_id) : null);
      if (!userId) continue;
      decisions.push({ step: i + 1, userId, decision: "approved", comment: null, viaEmail: Boolean(token), at: token ? utc(token.used_at) : recordedAt });
    }
    if (status === "rejected") {
      const step = approvalStep + 1;
      const token = tokens.get(`${r.pyt_id}|${STEP_KEYS[step - 1]}_reject`);
      const userId = (await userOf(r.rejected_by)) ?? (token ? await userOf(token.user_id) : null);
      if (userId) decisions.push({ step, userId, decision: "rejected", comment: clean(r.reject_reason), viaEmail: Boolean(token), at: r.rejected_at ? utc(r.rejected_at) : recordedAt });
    }
    for (const d of decisions) {
      await tx.approvalDecision.create({
        data: { type: "WALLET_DEPOSIT", documentId: topUp.id, step: d.step, stepName: ["Primary approval", "Secondary approval", "Final approval"][d.step - 1]!,
          decision: d.decision, userId: d.userId, comment: d.comment, viaEmail: d.viaEmail, createdAt: d.at },
      });
    }
    await ids.set(key, r.pyt_id, "WalletDeposit", topUp.id, "created");
    if (status === "pending") {
      report.skips.push({ table, oldId: String(r.pyt_id), reason: `NOTE pending ${r.amount}: carries on in the new app at "${["Primary approval", "Secondary approval", "Final approval"][approvalStep]}"` });
    }
    report.created();
  }
}
