/**
 * Money a client has paid and not yet used → their wallet.
 *
 * In the old system it is an advance (tbl_client_advance_detail): a post-paid
 * invoice paid over its amount, the excess kept for the next one. What is
 * left of each (remaining_amount) goes into the client's wallet as a DEPOSIT
 * naming the payment it came from, so the wallet's history explains it.
 * One wallet per client: the one they have, or a new one. Once only per advance.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

export async function migrateWallets(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const advances = await readOld<{ id: number; client_id: number; payment_ref: string | null; remaining_amount: number; source_invoice_code: string | null }>(tx,
    "SELECT id, client_id, payment_ref, remaining_amount, source_invoice_code FROM {old}.tbl_client_advance_detail WHERE remaining_amount > 0 ORDER BY id");
  for (const a of advances) {
    const table = "tbl_client_advance_detail";
    if (await ids.has(table, a.id)) { report.existing(); continue; }
    const clientId = await ids.get("tbl_clients", a.client_id);
    if (!clientId) { report.reject(table, a.id, `${a.remaining_amount} for client ${a.client_id}, who was not carried over`); continue; }
    const amount = new Prisma.Decimal(a.remaining_amount).toDecimalPlaces(2);
    if (amount.lessThanOrEqualTo(0)) { report.skip(table, a.id, `remaining ${a.remaining_amount} rounds to 0`); continue; }
    const wallet = await tx.clientWallet.findFirst({ where: { clientId, status: "active" }, orderBy: { createdAt: "asc" }, select: { id: true } })
      ?? await tx.clientWallet.create({ data: { clientId, createdAtBy: actor.id }, select: { id: true } });
    await tx.clientWallet.update({ where: { id: wallet.id }, data: { amount: { increment: amount } } });
    const t = await tx.walletTransaction.create({
      data: { clientWalletId: wallet.id, type: "DEPOSIT", direction: "IN", amount,
        referenceId: [a.payment_ref, a.source_invoice_code].filter(Boolean).join(" / ").slice(0, 190) || `old advance ${a.id}` },
      select: { id: true },
    });
    await ids.set(table, a.id, "walletTransaction", t.id, "created");
    report.created();
  }
}
