/**
 * Old prices → new, AS RECORDED (the user's rule of 2026-12-23): an old price
 * is per old quantity (a litre of oil, a piece, a cylinder) and LubBay keeps
 * every price per litre / piece, so it goes across as it is — RUBIA XT 12X1L
 * at 6,504.37 a litre stays 6,504.37. Only where a new pack measures in a
 * different quantity from the old one (see oldPerPack) is it scaled, by the
 * same ratio the quantities are.
 *
 *   tbl_item_price (p_status 1): order_price → LubBayOrderPrice.price (P.Price, shared by every site)
 *                                price       → LubBayOrderPrice.sellingPrice (U/S.Price, shared by every site)
 *   tbl_iSte_price (p_sts 1, retail, per site; latest) → SiteItemPrice, a site's own price, only where it
 *       differs from the shared one: s_price → price (U/S.Price), p_price → purchasePrice (P.Price)
 *
 * Every site buys and sells at the shared prices; a site differs only where it
 * was given its own. An old site price equal to the shared one is not carried:
 * the site stays on the shared price and follows it when it changes.
 *
 * Where the new database has no active price for that unit (and site), the
 * converted old price is set.
 *
 * Order prices: one already there is kept and listed when it differs — unless
 * it equals the old price unconverted: that is a per-litre price sitting on a
 * carton, a mistake, and it is corrected.
 *
 * Site prices: the old system is right. One typed in the new system before the
 * migration is replaced when it differs, whatever it is: on 2026-12-07 the old
 * system's January prices were typed per litre on whole packs, a day before it
 * raised them, and 59 wrong prices went to production because they no longer
 * equalled the old price in force. Only a price set or removed here after the
 * migration carried that site and unit stands: it is kept and listed. Fuel is
 * the exception — sold from a tank at the company price, and the old table
 * still holds years-old fuel prices: one already here is kept and listed.
 * `pnpm legacy:check` compares every site price and fails on a wrong one.
 *
 * As the app does with any new price, a wrong one is switched off (kept as
 * history) and the converted one becomes the price in force.
 * Several old packs on one new unit: the most recent price wins.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { migrationActor, oldPerPack, readOld, type IdMap, type Report, type Tx } from "../context.js";
import { CENTRAL } from "./sites.js";

const money = (n: number) => Math.round(n * 100) / 100;

/** The price in force is the old price per litre (or per piece) on a pack: it must be per pack. */
const perOldUnit = (existing: number, converted: number, oldPrice: number) =>
  Math.abs(existing - oldPrice) < 0.01 && Math.abs(oldPrice - converted) >= 0.01;

function keep(report: Report, table: string, oldId: string, label: string, existing: number, converted: number) {
  if (Math.abs(existing - converted) < 0.01) return;
  report.skips.push({ table, oldId, reason: `${label}: KEPT ${existing}; the old system says ${converted}` });
}
const corrected = (report: Report, table: string, oldId: string, label: string, existing: number, converted: number) =>
  report.skips.push({ table, oldId, reason: `${label}: CORRECTED ${existing} → ${converted}, the old system's price` });

export async function migratePrices(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const packs = await ids.all("tbl_item_assign");
  const labels = new Map((await tx.itemUnit.findMany({ where: { id: { in: [...new Set([...packs.values()].map((p) => p.newId))] } },
    select: { id: true, item: { select: { name: true } }, unit: { select: { code: true } } } })).map((u) => [u.id, `${u.item.name} ${u.unit.code}`]));
  const sizes = new Map((await tx.itemUnit.findMany({ where: { id: { in: [...new Set([...packs.values()].map((p) => p.newId))] } },
    select: { id: true, factorialValue: true } })).map((u) => [u.id, Number(u.factorialValue) || 1]));
  /** Old price → per unit of the new pack's base measure: 1 wherever both measure the same thing. */
  const perPack = (pack: { newId: string; factor: number }) => oldPerPack(pack.factor) / (sizes.get(pack.newId) ?? 1);

  // ── Order prices ──
  // order_price is the purchase price (P.Price); price is the unit selling price (U/S.Price).
  const orderRows = await readOld<{ price_id: number; assign_id: number; order_price: number; price: number | null; done_at: Date | null }>(tx,
    "SELECT price_id, assign_id, order_price, price, done_at FROM {old}.tbl_item_price WHERE p_status = 1 AND order_price > 0 ORDER BY done_at DESC, price_id DESC");
  const orderSeen = new Set<string>();
  for (const row of orderRows) {
    const table = "tbl_item_price";
    const pack = packs.get(String(row.assign_id));
    // Done on an earlier run: still the newest price for its unit, so older ones stay skipped.
    const selling = pack && Number(row.price) > 0 ? new Prisma.Decimal(money(Number(row.price) * perPack(pack))) : null;
    if (await ids.has(table, row.price_id)) {
      if (pack) orderSeen.add(pack.newId);
      // Carried over before the selling price was: fill it in, but only beside the purchase price it
      // came with: once P.Price was changed here, the old selling price no longer goes with it.
      const newId = await ids.get(table, row.price_id);
      const bought = pack ? new Prisma.Decimal(money(Number(row.order_price) * perPack(pack))) : null;
      if (newId && selling && bought) await tx.lubBayOrderPrice.updateMany({ where: { id: newId, sellingPrice: null, price: bought }, data: { sellingPrice: selling } });
      report.existing();
      continue;
    }
    if (!pack) { report.skip(table, row.price_id, "its product was not carried over"); continue; }
    if (orderSeen.has(pack.newId)) { report.skip(table, row.price_id, "an older price for the same new unit"); continue; }
    orderSeen.add(pack.newId);
    const price = money(Number(row.order_price) * perPack(pack));
    const current = await tx.lubBayOrderPrice.findFirst({ where: { itemUnitId: pack.newId, status: "active" }, orderBy: { createdAt: "desc" }, select: { id: true, price: true } });
    const label = `order price ${labels.get(pack.newId)}`;
    if (current && perOldUnit(Number(current.price), price, Number(row.order_price))) {
      await tx.lubBayOrderPrice.updateMany({ where: { itemUnitId: pack.newId, status: "active" }, data: { status: "inactive" } });
      corrected(report, table, String(row.price_id), label, Number(current.price), price);
    } else if (current) {
      keep(report, table, String(row.price_id), label, Number(current.price), price);
      if (selling) await tx.lubBayOrderPrice.updateMany({ where: { id: current.id, sellingPrice: null, price: new Prisma.Decimal(price) }, data: { sellingPrice: selling } });
      await ids.set(table, row.price_id, "LubBayOrderPrice", current.id, "matched");
      report.matched();
      continue;
    }
    const made = await tx.lubBayOrderPrice.create({ data: { itemUnitId: pack.newId, price: new Prisma.Decimal(price), sellingPrice: selling, createdBy: actor.id }, select: { id: true } });
    await ids.set(table, row.price_id, "LubBayOrderPrice", made.id, "created");
    report.created();
  }

  // ── Selling prices per site ──
  // The shared prices each pack has now (just carried above), to tell a site's own price from the shared one.
  const shared = new Map((await tx.lubBayOrderPrice.findMany({ where: { status: "active" }, orderBy: { createdAt: "asc" }, select: { itemUnitId: true, price: true, sellingPrice: true } }))
    .map((row) => [row.itemUnitId, { purchase: Number(row.price), selling: row.sellingPrice === null ? null : Number(row.sellingPrice) }]));
  const siteRows = await readOld<{ sprice_id: number; asgn_id: number; iSite_id: number; s_price: number; p_price: number | null }>(tx, `
    SELECT sprice_id, asgn_id, iSite_id, s_price, p_price FROM {old}.tbl_iSte_price
    WHERE p_sts = 1 AND type_id = 2 AND s_price > 0 ORDER BY recorded_date DESC, sprice_id DESC`);
  const siteSeen = new Set<string>();
  const fuel = new Set((await tx.itemUnit.findMany({ where: { item: { cuves: { some: {} } } }, select: { id: true } })).map((u) => u.id));
  // What earlier runs carried: an active price that is none of these, where one was carried, was set by staff since.
  const carried = new Set([...(await ids.all("tbl_iSte_price")).values()].map((row) => row.newId));
  const carriedAt = new Set((await tx.siteItemPrice.findMany({ where: { id: { in: [...carried] } }, select: { siteId: true, itemUnitId: true } }))
    .map((row) => `${row.siteId}|${row.itemUnitId}`));
  for (const row of siteRows) {
    const table = "tbl_iSte_price";
    const pack = packs.get(String(row.asgn_id));
    const siteId = await ids.get("tbl_sites", row.iSite_id);
    // Its own purchase price, when one was typed and it is not the shared one.
    const ownPurchase = (unitId: string) => {
      if (!pack || !(Number(row.p_price) > 0)) return null;
      const value = money(Number(row.p_price) * perPack(pack));
      const base = shared.get(unitId)?.purchase;
      return base !== undefined && Math.abs(base - value) < 0.01 ? null : value;
    };
    if (!pack) { report.skip(table, row.sprice_id, "its product was not carried over"); continue; }
    if (!siteId) { report.skip(table, row.sprice_id, `site ${row.iSite_id} was not carried over`); continue; }
    if (siteId === CENTRAL) { report.skip(table, row.sprice_id, "central stock does not sell"); continue; }
    const key = `${siteId}|${pack.newId}`;
    const known = await ids.get(table, row.sprice_id);
    if (siteSeen.has(key)) {
      if (known) report.existing(); else report.skip(table, row.sprice_id, "an older price for the same site and unit");
      continue;
    }
    siteSeen.add(key);
    const price = money(Number(row.s_price) * perPack(pack));
    const purchase = ownPurchase(pack.newId);
    const current = await tx.siteItemPrice.findFirst({ where: { siteId, itemUnitId: pack.newId, status: "active" }, orderBy: { createdAt: "desc" }, select: { id: true, price: true, purchasePrice: true } });
    const sharedSelling = shared.get(pack.newId)?.selling;
    // The same as the shared prices: nothing of its own to carry; the site keeps following the shared ones.
    if (!current && purchase === null && sharedSelling != null && Math.abs(sharedSelling - price) < 0.01) {
      report.skip(table, row.sprice_id, "the same as the shared U/S.Price on Order Pricing: the site sells at the shared price");
      continue;
    }
    const label = `site price ${labels.get(pack.newId)} (old site ${row.iSite_id})`;
    if (carriedAt.has(key) && (!current || !carried.has(current.id))) {
      if (known) report.existing();
      else report.skip(table, row.sprice_id, current
        ? `${label}: KEPT ${Number(current.price)}, set here since the migration; the old system says ${price}`
        : `${label}: removed here since the migration; the old system says ${price}`);
      continue;
    }
    if (current && Math.abs(Number(current.price) - price) < 0.01) {
      // Its own purchase price, carried over before a site could have one: fill it in, never over one set since.
      if (purchase !== null) await tx.siteItemPrice.updateMany({ where: { id: current.id, purchasePrice: null }, data: { purchasePrice: new Prisma.Decimal(purchase) } });
      if (known) { report.existing(); continue; }
      await ids.set(table, row.sprice_id, "SiteItemPrice", current.id, "matched");
      report.matched();
      continue;
    }
    if (current && fuel.has(pack.newId)) {
      if (known) { report.existing(); continue; }
      keep(report, table, String(row.sprice_id), label, Number(current.price), price);
      await ids.set(table, row.sprice_id, "SiteItemPrice", current.id, "matched");
      report.matched();
      continue;
    }
    if (current) {
      await tx.siteItemPrice.updateMany({ where: { siteId, itemUnitId: pack.newId, status: "active" }, data: { status: "inactive" } });
      corrected(report, table, String(row.sprice_id), label, Number(current.price), price);
    }
    const made = await tx.siteItemPrice.create({
      data: { siteId, itemUnitId: pack.newId, price: new Prisma.Decimal(price), purchasePrice: purchase === null ? (current?.purchasePrice ?? null) : new Prisma.Decimal(purchase), createdBy: actor.id },
      select: { id: true },
    });
    if (known) await ids.remap(table, row.sprice_id, made.id, "created");
    else await ids.set(table, row.sprice_id, "SiteItemPrice", made.id, "created");
    report.created();
  }
}
