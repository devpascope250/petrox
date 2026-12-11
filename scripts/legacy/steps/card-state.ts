/**
 * card-state — repairs cards carried over before clients.ts mapped the old
 * tbl_cards.state: the old 1 ("in use") was copied as is, which the pump reads
 * as "busy with an open sale", so the card was refused (CARD_BUSY).
 *
 * For each card from tbl_cards whose legacyState is not yet recorded: keep the
 * old value in legacyState and set state by pumpState (old 1 → free 0; 0 and 2
 * stay). A card held right now by an open (initiated) sale is left busy, and
 * listed. Runs once per card; a rerun changes nothing.
 */
import { readOld, type IdMap, type Report, type Tx } from "../context.js";
import { pumpState } from "./clients.js";

export async function migrateCardState(tx: Tx, ids: IdMap, report: Report) {
  const cards = await ids.all("tbl_cards");
  const old = await readOld<{ id: number; state: number | null }>(tx, "SELECT card_id id, state FROM {old}.tbl_cards");
  const open = new Set((await tx.generalTransaction.findMany({ where: { status: "initiated" }, select: { cardCopy: { select: { cardId: true } } } }))
    .map((s) => s.cardCopy?.cardId.toString()).filter(Boolean));
  const byTarget = new Map<number, bigint[]>();
  for (const o of old) {
    const newId = cards.get(String(o.id))?.newId;
    if (!newId) { report.skip("tbl_cards", o.id, "card not carried over"); continue; }
    const card = await tx.card.findUnique({ where: { id: BigInt(newId) }, select: { state: true, legacyState: true } });
    if (!card) { report.reject("tbl_cards", o.id, `card ${newId} no longer here`); continue; }
    if (card.legacyState !== null) { report.existing(); continue; }
    const state = pumpState(o.state);
    if (state !== card.state && open.has(newId)) {
      report.skips.push({ table: "tbl_cards", oldId: String(o.id), reason: `NOTE card ${newId} is at a pump now (open sale): left busy, old state recorded` });
      await tx.card.update({ where: { id: BigInt(newId) }, data: { legacyState: o.state ?? 0 } });
      report.matched();
      continue;
    }
    const key = (o.state ?? 0) * 10 + state;
    byTarget.set(key, [...(byTarget.get(key) ?? []), BigInt(newId)]);
  }
  for (const [key, list] of byTarget) {
    const legacyState = Math.floor(key / 10), state = key % 10;
    for (let i = 0; i < list.length; i += 1000) {
      const done = await tx.card.updateMany({ where: { id: { in: list.slice(i, i + 1000) }, legacyState: null }, data: { legacyState, state } });
      for (let n = 0; n < done.count; n++) report.matched();
    }
    report.skips.push({ table: "tbl_cards", oldId: "-", reason: `NOTE old state ${legacyState} → ${state}: ${list.length} cards` });
  }
}
