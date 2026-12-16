/**
 * Phase 11 — top-up: carry over what the old system recorded after the last
 * run, into a database that is already in use. Nothing the new system wrote
 * itself is reset: balances move by what moved in the old system.
 *
 * The other phases already skip what they carried over (the id map); the rota
 * and the bay ledger read past a watermark (rota-topup, lubbay-topup). This
 * file holds the two steps that are only for a top-up:
 *
 *   old-edits         old sales already carried over, changed in the old system
 *                     since: the EBM slip number, printed, a price that was 0.
 *                     A value the new system already has is never overwritten.
 *                     Deleted there: a forecourt taking goes; a sale is listed.
 *   balances-topup    cards, tanks and client wallets, last in the phase:
 *     · a card moves by its old balance now − its old balance at the last run
 *       (legacy_prev_cards). The ledger rows this top-up added explain most of
 *       it; the rest is one ADJUSTMENT, so the ledger still adds up.
 *     · a tank moves by the litres this top-up added to its ledger (sales and
 *       deliveries carried over since the last run).
 *     · an old advance already in a wallet moves the wallet by what was used
 *       of it in the old system since (legacy_prev_advances); a new advance is
 *       the wallets step's.
 *   Then the snapshot tables take the old values as they are now.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { LEGACY_DB, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";
import { OLD_SALE_ON_CARD } from "./fuel-history.js";

const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v);
const DB = `\`${LEGACY_DB}\``;

/** When the database was built: the 2026-12-14 export was taken that morning (Kigali), and every later change counts. */
const FIRST_EXPORT_AT = "2026-12-14 11:00:00";
/** The id map's rows up to then are the first build's (it ran on the evening of the 14th). */
const FIRST_SYNC_AT = "2026-12-15 00:00:00";
/** The highest card ledger id the first build left: production went on from there. */
const FIRST_CARD_LEDGER_ID = 153288;

async function stamp(ids: IdMap, name: string, fallback: string) {
  return (await ids.get("watermark:topup", name)) ?? fallback;
}
async function setStamp(ids: IdMap, name: string, value: string) {
  if (await ids.has("watermark:topup", name)) await ids.remap("watermark:topup", name, value, "created");
  else await ids.set("watermark:topup", name, "watermark", value, "created");
}

// ── Old edits ──

type Edited = { id: number; ebm: string | null; print: number | null; price: number; status: number; updated: Date };

export async function migrateOldEdits(tx: Tx, ids: IdMap, report: Report) {
  const since = await stamp(ids, "edits", FIRST_EXPORT_AT);
  const rows = await readOld<Edited>(tx, `
    SELECT t.trans_id id, t.ebm_slip_no ebm, t.print_status print, t.price, t.status, t.updatedAt updated
    FROM {old}.tbl_transaction t JOIN {old}.legacy_id_map m ON m.old_table = 'tbl_transaction' AND m.old_id = t.trans_id AND m.new_table = 'GeneralTransaction'
    WHERE t.updatedAt > ? ORDER BY t.updatedAt`, since);
  let latest = since;
  const tally = { ebm: 0, printed: 0, price: 0, cancelled: 0 };
  for (const r of rows) {
    const stampOf = r.updated.toISOString().slice(0, 19).replace("T", " ");
    if (stampOf > latest) latest = stampOf;
    const id = (await ids.get("tbl_transaction", r.id))!;
    const sale = await tx.generalTransaction.findUnique({
      where: { id }, select: { ebmSlipNo: true, printStatus: true, unitPrice: true, quantity: true, status: true },
    });
    if (!sale) { report.skip("tbl_transaction", r.id, "edited in the old system, but its sale is no longer here"); continue; }
    const data: Prisma.GeneralTransactionUpdateInput = {};
    const ebm = r.ebm?.trim();
    if (ebm && !sale.ebmSlipNo) { data.ebmSlipNo = ebm; tally.ebm++; }
    if (Number(r.print) > 0 && !sale.printStatus) { data.printStatus = true; tally.printed++; }
    if (Number(r.price) > 0 && D(sale.unitPrice ?? 0).isZero()) { data.unitPrice = D(r.price).toDecimalPlaces(2); tally.price++; }
    if (Number(r.status) !== 1 && sale.status === "confirmed") {
      tally.cancelled++;
      report.skips.push({ table: "tbl_transaction", oldId: String(r.id), reason: `CHECK: cancelled in the old system after it was carried over (status ${r.status}); cancel it in the app if it should be` });
    }
    if (!Object.keys(data).length) { report.existing(); continue; }
    await tx.generalTransaction.update({ where: { id }, data });
    if (data.unitPrice) {
      // The forecourt copy of the sale: its tank movement names both.
      const move = await tx.cuveTransaction.findUnique({ where: { generalTransactionId: id }, select: { saleId: true } });
      if (move?.saleId) await tx.fuelSale.update({ where: { id: move.saleId }, data: { unitPrice: data.unitPrice as Prisma.Decimal } });
    }
    report.created();
  }
  // Deleted in the old system since: a forecourt taking is the old row's alone, so it goes too;
  // a sale has moved tanks, cards and invoices here, so it is listed for a person to cancel.
  const goneTakings = await readOld<{ old_id: string; new_id: string }>(tx, `
    SELECT m.old_id, m.new_id FROM {old}.legacy_id_map m LEFT JOIN {old}.tbl_nozzle_trans o ON o.transId = m.old_id
    WHERE m.old_table = 'station_taking' AND o.transId IS NULL`);
  for (const g of goneTakings) {
    await tx.stationTaking.deleteMany({ where: { id: g.new_id } });
    await tx.$executeRawUnsafe(`DELETE FROM ${DB}.legacy_id_map WHERE old_table = 'station_taking' AND old_id = ?`, g.old_id);
    report.skips.push({ table: "tbl_nozzle_trans", oldId: g.old_id, reason: "deleted in the old system: its forecourt taking removed here too" });
  }
  const goneSales = await readOld<{ old_id: string }>(tx, `
    SELECT m.old_id FROM {old}.legacy_id_map m LEFT JOIN {old}.tbl_transaction o ON o.trans_id = m.old_id
    WHERE m.old_table = 'tbl_transaction' AND m.new_table = 'GeneralTransaction' AND o.trans_id IS NULL`);
  for (const g of goneSales) {
    report.skips.push({ table: "tbl_transaction", oldId: g.old_id, reason: "CHECK: deleted in the old system after it was carried over; cancel it in the app if it should be" });
  }
  await setStamp(ids, "edits", latest);
  report.skips.unshift({ table: "old_edits", oldId: "summary", reason:
    `${rows.length} old sales edited since ${since}: ${tally.ebm} EBM numbers, ${tally.printed} printed, ${tally.price} prices filled; ${tally.cancelled} cancelled there (listed); `
    + `deleted there since: ${goneTakings.length} forecourt takings removed, ${goneSales.length} sales listed` });
}

// ── Balances ──

export async function migrateBalancesTopup(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const since = await stamp(ids, "balances", FIRST_SYNC_AT);
  const ledgerFrom = Number(await stamp(ids, "card-ledger", String(FIRST_CARD_LEDGER_ID)));
  const now = new Date();
  const [{ noted }] = await readOld<{ noted: bigint }>(tx, "SELECT COUNT(*) noted FROM {old}.legacy_prev_cards");
  if (!Number(noted)) throw new Error("legacy_prev_cards is empty: the old balances of the last run are missing, so nothing could be moved by what changed since");

  // ── Cards ──
  const cards = await readOld<{ card_id: number; now: unknown; prev: unknown }>(tx, `
    SELECT c.card_id, COALESCE(c.balance, 0) now, p.balance prev FROM {old}.tbl_cards c JOIN {old}.legacy_prev_cards p ON p.card_id = c.card_id`);
  // What this top-up added to each card's ledger: old sales paid by card, old top-ups.
  const added = new Map<string, Prisma.Decimal>();
  const addedRows = await tx.$queryRawUnsafe<{ cardId: bigint; net: unknown }[]>(`
    SELECT cc.cardId, SUM(IF(t.direction = 'IN', t.amount, -t.amount)) net
    FROM CardCopyTransaction t JOIN CardCopy cc ON cc.id = t.carfdCopyId
    WHERE t.id > ? AND (t.note = ? OR t.id IN (SELECT CAST(new_id AS UNSIGNED) FROM ${DB}.legacy_id_map WHERE old_table = 'tbl_card_payment' AND created_at > ?))
    GROUP BY cc.cardId`, ledgerFrom, OLD_SALE_ON_CARD, since);
  for (const r of addedRows) added.set(String(r.cardId), D(String(r.net)));
  const cardTally = { moved: 0, total: D(0), adjusted: 0, adjustedTotal: D(0) };
  for (const c of cards) {
    const delta = D(String(c.now)).minus(D(String(c.prev)));
    const cardId = await ids.get("tbl_cards", c.card_id);
    if (!cardId) continue;
    const rows = added.get(cardId) ?? D(0);
    if (delta.isZero() && rows.isZero()) continue;
    await tx.card.update({ where: { id: BigInt(cardId) }, data: { balance: { increment: delta } } });
    cardTally.moved++;
    cardTally.total = cardTally.total.plus(delta);
    const rest = delta.minus(rows);
    if (rest.isZero()) continue;
    const assignment = await tx.cardCopy.findFirst({
      where: { cardId: BigInt(cardId) }, orderBy: [{ status: "desc" }, { cardCopyId: { sort: "asc", nulls: "first" } }, { id: "asc" }], select: { id: true },
    });
    if (!assignment) { report.skips.push({ table: "tbl_cards", oldId: String(c.card_id), reason: `CHECK: ${rest} moved in the old system with no ledger row; the card has no assignment to record it on` }); continue; }
    await tx.cardCopyTransaction.create({
      data: {
        carfdCopyId: assignment.id, type: "ADJUSTMENT", direction: rest.isNegative() ? "OUT" : "IN", amount: rest.abs(), createdById: actor.id, createdAt: now,
        note: `Top-up from the old system: its balance went ${c.prev} → ${c.now}; the rows carried over explain ${rows}`,
      },
    });
    cardTally.adjusted++;
    cardTally.adjustedTotal = cardTally.adjustedTotal.plus(rest);
  }

  // A card new in this top-up opened at the old balance as it is now, and its sales and top-ups
  // came in after: its opening becomes that balance − the rest of its ledger, as the first build did.
  const openings = await tx.$queryRawUnsafe<{ old_id: string; new_id: string }[]>(
    `SELECT old_id, new_id FROM ${DB}.legacy_id_map WHERE old_table = 'card_opening' AND created_at > ?`, since);
  let rebased = 0;
  for (const o of openings) {
    const row = await tx.cardCopyTransaction.findUnique({ where: { id: BigInt(o.new_id) }, select: { cardCopy: { select: { cardId: true, card: { select: { balance: true } } } } } });
    if (!row) continue;
    const sums = await tx.cardCopyTransaction.groupBy({
      by: ["direction"], _sum: { amount: true }, where: { cardCopy: { cardId: row.cardCopy.cardId }, id: { not: BigInt(o.new_id) } },
    });
    const history = sums.reduce((n, s) => (s.direction === "IN" ? n.plus(s._sum.amount ?? 0) : n.minus(s._sum.amount ?? 0)), D(0));
    const opening = row.cardCopy.card.balance.minus(history);
    await tx.cardCopyTransaction.update({
      where: { id: BigInt(o.new_id) },
      data: { direction: opening.isNegative() ? "OUT" : "IN", amount: opening.abs(), note: `Opening: old balance ${row.cardCopy.card.balance} − its history carried over (${history})` },
    });
    rebased++;
  }

  // ── Tanks: the litres this top-up put on their ledgers ──
  const tankRows = await tx.$queryRawUnsafe<{ cuveId: string; net: unknown }[]>(`
    SELECT t.cuveId, SUM(IF(t.direction = 'IN', t.quantity, -t.quantity)) net FROM CuveTransaction t
    WHERE t.generalTransactionId IN (SELECT new_id FROM ${DB}.legacy_id_map WHERE new_table = 'GeneralTransaction' AND created_at > ?)
       OR t.orderReceptionId IN (SELECT new_id FROM ${DB}.legacy_id_map WHERE new_table = 'OrderReception' AND created_at > ?)
    GROUP BY t.cuveId`, since, since);
  let tankTotal = D(0);
  for (const t of tankRows) {
    let net = D(String(t.net));
    if (net.isZero()) continue;
    // The tank was lined up with an old dip at the first build: what this top-up dated before that
    // dip is already in it. Those rows go into the opening row instead, so the level does not count them twice.
    const opening = await tx.cuveTransaction.findFirst({
      where: { cuveId: t.cuveId, type: "adjusted", note: { startsWith: "Opening level: last old dip" } }, orderBy: { createdAt: "desc" },
      select: { id: true, createdAt: true, quantity: true, direction: true, note: true },
    });
    if (opening) {
      const [early] = await tx.$queryRawUnsafe<{ net: unknown }[]>(`
        SELECT COALESCE(SUM(IF(t.direction = 'IN', t.quantity, -t.quantity)), 0) net FROM CuveTransaction t
        WHERE t.cuveId = ? AND t.createdAt <= ? AND (
          t.generalTransactionId IN (SELECT new_id FROM ${DB}.legacy_id_map WHERE new_table = 'GeneralTransaction' AND created_at > ?)
          OR t.orderReceptionId IN (SELECT new_id FROM ${DB}.legacy_id_map WHERE new_table = 'OrderReception' AND created_at > ?))`,
        t.cuveId, opening.createdAt, since, since);
      const before = D(String(early.net));
      if (!before.isZero()) {
        const signed = (opening.direction === "IN" ? D(opening.quantity) : D(opening.quantity).neg()).minus(before);
        await tx.cuveTransaction.update({
          where: { id: opening.id },
          data: { direction: signed.isNegative() ? "OUT" : "IN", quantity: signed.abs(), note: `${opening.note ?? ""}; top-up: ${before} L dated before the dip`.slice(0, 191) },
        });
        net = net.minus(before);
      }
    }
    if (net.isZero()) continue;
    const tank = await tx.tblCuve.update({ where: { id: t.cuveId }, data: { balance: { increment: net } }, select: { name: true, balance: true } });
    tankTotal = tankTotal.plus(net);
    const oldTank = await readOld<{ cuve_id: number }>(tx, `SELECT old_id cuve_id FROM {old}.legacy_id_map WHERE old_table = 'tbl_cuve' AND new_id = ?`, t.cuveId);
    const dip = oldTank[0] && (await readOld<{ d: Date; v: unknown }>(tx,
      "SELECT duedate d, end_guage v FROM {old}.tbl_tank_gauge WHERE cuve_id = ? ORDER BY duedate DESC, guage_id DESC LIMIT 1", oldTank[0].cuve_id))[0];
    report.skips.push({ table: "tbl_cuve", oldId: t.cuveId, reason: `NOTE ${tank.name}: ${net} L from the top-up, now ${tank.balance} L`
      + (dip ? `; last old dip ${dip.d.toISOString().slice(0, 10)}: ${dip.v} L` : "") });
  }

  // ── Wallets: old advances used since ──
  const advances = await readOld<{ id: number; client_id: number; now: unknown; prev: unknown; ref: string | null }>(tx, `
    SELECT a.id, a.client_id, COALESCE(a.remaining_amount, 0) now, p.remaining prev, a.payment_ref ref
    FROM {old}.tbl_client_advance_detail a JOIN {old}.legacy_prev_advances p ON p.id = a.id WHERE COALESCE(a.remaining_amount, 0) <> p.remaining`);
  let walletTotal = D(0), walletMoves = 0;
  for (const a of advances) {
    const delta = D(String(a.now)).minus(D(String(a.prev)));
    const clientId = await ids.get("tbl_clients", a.client_id);
    const wallet = clientId && await tx.clientWallet.findFirst({ where: { clientId, status: "active" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!wallet) { report.skips.push({ table: "tbl_client_advance_detail", oldId: String(a.id), reason: `CHECK: ${delta} moved on an old advance whose client has no wallet here` }); continue; }
    await tx.clientWallet.update({ where: { id: wallet.id }, data: { amount: { increment: delta } } });
    await tx.walletTransaction.create({
      data: {
        clientWalletId: wallet.id, type: delta.isNegative() ? "PAYMENT" : "ADJUSTMENT", direction: delta.isNegative() ? "OUT" : "IN", amount: delta.abs(),
        referenceId: `old advance ${a.id}${a.ref ? ` / ${a.ref}` : ""}: ${a.prev} → ${a.now} in the old system`.slice(0, 190),
      },
    });
    walletMoves++;
    walletTotal = walletTotal.plus(delta);
  }

  // ── The old values as they are now, for the next top-up ──
  await tx.$executeRawUnsafe(`REPLACE INTO ${DB}.legacy_prev_cards (card_id, balance) SELECT card_id, COALESCE(balance, 0) FROM ${DB}.tbl_cards`);
  await tx.$executeRawUnsafe(`REPLACE INTO ${DB}.legacy_prev_advances (id, remaining) SELECT id, COALESCE(remaining_amount, 0) FROM ${DB}.tbl_client_advance_detail`);
  const [{ top }] = await tx.$queryRawUnsafe<{ top: bigint | null }[]>("SELECT MAX(id) top FROM CardCopyTransaction");
  await setStamp(ids, "card-ledger", String(top ?? ledgerFrom));
  // The id map stamps its rows with the server's clock: read the moment from it too.
  const [{ at }] = await tx.$queryRawUnsafe<{ at: string }[]>("SELECT DATE_FORMAT(NOW(3), '%Y-%m-%d %H:%i:%s.%f') at");
  await setStamp(ids, "balances", at);

  report.counts.created += cardTally.moved + tankRows.length + walletMoves;
  report.skips.unshift({ table: "balances_topup", oldId: "summary", reason:
    `since ${since}: ${cardTally.moved} cards moved by ${cardTally.total} (${cardTally.adjusted} needed an adjustment row, ${cardTally.adjustedTotal}); ${rebased} new cards' openings set under their history; `
    + `${tankRows.length} tanks moved by ${tankTotal} L; ${walletMoves} wallet moves from old advances, ${walletTotal}` });
}
