/**
 * client-discounts (phase 2) — the old client discount: tbl_clients.discount,
 * RWF off each litre (discount_type 1), on every product, at every station, at
 * any quantity. It becomes a `fixed`, `perLitre` Discount for that client, no
 * station, in force from HISTORY_FROM with no end; active when the client is.
 *
 * Past sales keep the discount they were given (fuel-history copies each
 * sale's own figure); this only decides what the pump gives from now on.
 *
 * Not carried: tbl_client_discount (per product/station rows never applied to a
 * sale) and tbl_discounts / tbl_discount_range (every rate 0) — listed.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { HISTORY_FROM, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

export async function migrateClientDiscounts(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const clients = await ids.all("tbl_clients");
  const rows = await readOld<{ id: number; name: string | null; discount: unknown; type: number | null }>(tx,
    "SELECT clientId id, client_name name, discount, discount_type type FROM {old}.tbl_clients WHERE discount > 0 ORDER BY clientId");
  for (const c of rows) {
    if (await ids.has("client_discount", c.id)) { report.existing(); continue; }
    const clientId = clients.get(String(c.id))?.newId;
    if (!clientId) { report.reject("tbl_clients", c.id, `${c.name}: discount ${c.discount} — client not carried over`); continue; }
    if (Number(c.type) !== 1) { report.reject("tbl_clients", c.id, `${c.name}: discount type ${c.type} is not RWF per litre — not created`); continue; }
    const client = await tx.client.findUniqueOrThrow({ where: { id: clientId }, select: { status: true } });
    const made = await tx.discount.create({
      data: {
        type: "fixed", unit: "perLitre", value: new Prisma.Decimal(String(c.discount)), clientId, siteId: null,
        status: client.status ? "active" : "inactive",
        validFrom: new Date(`${HISTORY_FROM}T00:00:00Z`), validTo: new Date("2099-12-31T23:59:59Z"), createdBy: actor.id,
      },
      select: { id: true },
    });
    await ids.set("client_discount", c.id, "Discount", made.id, "created");
    report.created();
  }
  for (const d of await readOld<{ id: number; client: number; product: number; discount: unknown; type: number; site: number; status: number }>(tx,
    "SELECT client_disc_id id, clientId client, assign_id product, discount, type, site_id site, status FROM {old}.tbl_client_discount")) {
    report.skip("tbl_client_discount", d.id, `client ${d.client}, product ${d.product}, station ${d.site}, discount ${d.discount ?? "none"} (type ${d.type}, status ${d.status}): never applied to a sale in the old system — not created`);
  }
  const [{ n, nonzero }] = await readOld<{ n: number; nonzero: number }>(tx, "SELECT COUNT(*) n, SUM(discount_rate > 0) nonzero FROM {old}.tbl_discounts");
  report.skips.push({ table: "tbl_discounts", oldId: "-", reason: `NOTE ${n} old range rates, ${Number(nonzero)} above 0: the old range discount gave nothing — not created` });
}
