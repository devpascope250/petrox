/**
 * fleet-orders — the old "client orders": tbl_orders → FleetOrder,
 * tbl_order_items → FleetOrderLine, tbl_order_fulfillments → FleetOrderFill.
 *
 *   order_code            → orderNo (kept)
 *   status 0/1/2/3        → pending / approved / fulfilled / cancelled
 *   card_id (tbl_cards)   → cardId: the physical card served on
 *   site_id               → siteId (0/none = any station)
 *   valid_until, notes    → validUntil, note
 *   document_file         → documentUrl https://mis.ikwim.com/client/order_docs/<file> (stays there)
 *   created_by/approved_by→ the users carried over (else the migration actor, said in the report)
 *   item status 0/1/2/3   → waiting / served / cancelled / partial
 *   fulfilled_qty         → served; is_full_tank, tank_capacity kept
 *   fulfillment           → a fill on its sale (already carried by fuel-history), litres before/after as recorded
 *
 * A fill whose litres differ from its sale's keeps the order's figure and says
 * so in its note (listed). Nothing is moved on cards or tanks: the sales are
 * already there.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const D = (v: unknown) => new Prisma.Decimal(String(v ?? 0));
const utc = (d: Date | null) => (d ? new Date(d.getTime() - 2 * 3600_000) : null);
export const LEGACY_ORDER_DOCS_URL = (process.env.LEGACY_ORDER_DOCS_URL ?? "https://mis.ikwim.com/client/order_docs").replace(/\/+$/, "");
const ORDER_STATUS = { 0: "pending", 1: "approved", 2: "fulfilled", 3: "cancelled" } as const;
const LINE_STATUS = { 0: "waiting", 1: "served", 2: "cancelled", 3: "partial" } as const;

export async function migrateFleetOrders(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const [clients, users, cards, sites, sales] = await Promise.all([
    ids.all("tbl_clients"), ids.all("tbl_users"), ids.all("tbl_cards"), ids.all("tbl_sites"), ids.all("tbl_transaction"),
  ]);
  const user = (u: unknown) => (Number(u) > 0 ? users.get(String(u))?.newId : undefined);

  const orders = await readOld<{
    id: number; code: string; client: number; card: number; site: number | null; valid: Date | null; notes: string | null; doc: string | null;
    status: number; approvedBy: number | null; approvedAt: Date | null; createdBy: number | null; createdAt: Date | null; updatedAt: Date | null;
  }>(tx, `SELECT order_id id, order_code code, client_id client, card_id card, site_id site, valid_until valid, notes, document_file doc,
    status, approved_by approvedBy, approved_at approvedAt, created_by createdBy, createdAt, updatedAt FROM {old}.tbl_orders ORDER BY order_id`);
  const items = await readOld<{
    id: number; order: number; plate: string; qty: unknown; served: unknown; full: number; cap: unknown; status: number; first: Date | null; last: Date | null;
  }>(tx, `SELECT item_id id, order_id \`order\`, plate_no plate, quantity qty, fulfilled_qty served, is_full_tank full, tank_capacity cap, status,
    first_served_at first, last_served_at last FROM {old}.tbl_order_items ORDER BY item_id`);
  const fills = await readOld<{
    id: number; item: number; order: number; trans: number; qty: unknown; before: unknown; after: unknown; site: number | null; user: number | null; at: Date | null;
    saleQty: unknown;
  }>(tx, `SELECT f.fulfillment_id id, f.item_id item, f.order_id \`order\`, f.trans_id trans, f.quantity qty, f.balance_before \`before\`, f.balance_after \`after\`,
    f.site_id site, f.user_id user, f.served_at at, t.quantity saleQty
    FROM {old}.tbl_order_fulfillments f LEFT JOIN {old}.tbl_transaction t ON t.trans_id = f.trans_id ORDER BY f.fulfillment_id`);

  const itemsOf = new Map<number, typeof items>();
  for (const i of items) itemsOf.set(Number(i.order), [...(itemsOf.get(Number(i.order)) ?? []), i]);
  const fillsOf = new Map<number, typeof fills>();
  for (const f of fills) fillsOf.set(Number(f.item), [...(fillsOf.get(Number(f.item)) ?? []), f]);
  const tally = { lines: 0, fills: 0, litresDiffer: 0, noSale: 0, byActor: 0 };

  for (const o of orders) {
    if (await ids.has("tbl_orders", o.id)) { report.existing(); continue; }
    const clientId = clients.get(String(o.client))?.newId;
    if (!clientId) { report.reject("tbl_orders", o.id, `${o.code}: client ${o.client} not carried over`); continue; }
    const cardId = cards.get(String(o.card))?.newId;
    if (!cardId) { report.reject("tbl_orders", o.id, `${o.code}: card ${o.card} not carried over`); continue; }
    const siteId = Number(o.site) > 0 ? sites.get(String(o.site))?.newId ?? null : null;
    if (Number(o.site) > 0 && !siteId) { report.reject("tbl_orders", o.id, `${o.code}: station ${o.site} not carried over`); continue; }
    const status = ORDER_STATUS[Number(o.status) as keyof typeof ORDER_STATUS];
    if (!status) { report.reject("tbl_orders", o.id, `${o.code}: unknown status ${o.status}`); continue; }
    const createdBy = user(o.createdBy);
    if (!createdBy) tally.byActor++;
    const lines = itemsOf.get(Number(o.id)) ?? [];
    if (!lines.length) { report.reject("tbl_orders", o.id, `${o.code}: no trucks on it`); continue; }

    const lastServed = lines.map((l) => l.last).filter(Boolean).sort((a, b) => b!.getTime() - a!.getTime())[0] ?? null;
    const order = await tx.fleetOrder.create({
      data: {
        orderNo: o.code, clientId, cardId: BigInt(cardId), siteId,
        validUntil: o.valid ? new Date(`${o.valid.toISOString().slice(0, 10)}T00:00:00Z`) : null,
        note: o.notes?.trim() || null,
        documentUrl: o.doc?.trim() ? `${LEGACY_ORDER_DOCS_URL}/${encodeURIComponent(o.doc.trim())}` : null,
        status, createdBy: createdBy ?? actor.id,
        approvedBy: status === "pending" ? null : user(o.approvedBy) ?? createdBy ?? actor.id,
        approvedAt: status === "pending" ? null : utc(o.approvedAt) ?? utc(o.createdAt),
        ...(status === "cancelled" ? { cancelledBy: createdBy ?? actor.id, cancelledAt: utc(o.updatedAt), cancelReason: "Cancelled in the old system" } : {}),
        ...(status === "fulfilled" ? { fulfilledAt: utc(lastServed) ?? utc(o.updatedAt) } : {}),
        createdAt: utc(o.createdAt) ?? new Date(),
      },
      select: { id: true },
    });
    for (const l of lines) {
      const line = await tx.fleetOrderLine.create({
        data: {
          orderId: order.id, plateNo: l.plate.trim().toUpperCase(), quantity: D(l.qty), served: D(l.served),
          isFullTank: Number(l.full) === 1, tankCapacity: Number(l.cap) > 0 ? D(l.cap) : null,
          status: LINE_STATUS[Number(l.status) as keyof typeof LINE_STATUS] ?? "waiting",
          firstServedAt: utc(l.first), lastServedAt: utc(l.last),
        },
        select: { id: true },
      });
      tally.lines++;
      for (const f of fillsOf.get(Number(l.id)) ?? []) {
        const transactionId = sales.get(String(f.trans))?.newId;
        if (!transactionId) { tally.noSale++; report.skip("tbl_order_fulfillments", f.id, `${o.code} ${l.plate}: its sale ${f.trans} was not carried over — fill not recorded (line totals kept as in the old system)`); continue; }
        const differs = f.saleQty !== null && !D(f.qty).eq(D(f.saleQty));
        if (differs) {
          tally.litresDiffer++;
          report.skips.push({ table: "tbl_order_fulfillments", oldId: String(f.id), reason: `NOTE ${o.code} ${l.plate}: the order counted ${D(f.qty).toFixed(2)} L, the sale was ${D(f.saleQty).toFixed(2)} L — kept as the order counted it` });
        }
        await tx.fleetOrderFill.create({
          data: {
            orderId: order.id, lineId: line.id, transactionId, quantity: D(f.qty), balanceBefore: D(f.before), balanceAfter: D(f.after),
            siteId: Number(f.site) > 0 ? sites.get(String(f.site))?.newId ?? null : null, servedBy: user(f.user) ?? null,
            servedAt: utc(f.at) ?? new Date(), note: differs ? `Old system: the order counted ${D(f.qty).toFixed(2)} L; the sale was ${D(f.saleQty).toFixed(2)} L` : null,
          },
        });
        // The sale points at its line, as a new one would.
        await tx.generalTransaction.update({ where: { id: transactionId }, data: { fleetOrderLineId: line.id } });
        tally.fills++;
      }
    }
    await ids.set("tbl_orders", o.id, "FleetOrder", order.id, "created");
    report.created();
  }
  report.skips.push({ table: "tbl_orders", oldId: "-", reason:
    `NOTE ${orders.length} old orders: ${tally.lines} trucks, ${tally.fills} fills linked to their sales; ${tally.litresDiffer} fills where the order's litres differ from the sale's (kept, listed); `
    + `${tally.noSale} fills whose sale is not here; ${tally.byActor} orders whose maker was not carried over (made by the migration actor)` });
}
