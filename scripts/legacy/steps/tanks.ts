/**
 * Tanks at the switch (phase 5), in this order:
 *
 *   tank-dips        every old dip (tbl_tank_gauge) → TankDip: the record the
 *                    balance is reconciled against. Nothing moves.
 *   tank-receptions  every old delivery into a tank (tbl_po_transaction with a
 *                    cuve) → an OrderReception "direct from supplier" (no
 *                    loading order: the old fuel came on a supplier P.O, never
 *                    through central stock) and its `received` ledger row.
 *   tank-levels      each tank starts from its LAST DIP: one `adjusted` ledger
 *                    row at the end of that day sets the ledger to the dip (what
 *                    the old recorded history could not explain — its sales were
 *                    measured by pump index, not by recorded sales), then what
 *                    was recorded after that day moves it. Balance = the ledger.
 *                    A tank with no dip keeps its balance as it is (the user,
 *                    2026-12-10) and is listed in the report.
 *
 * Every old row ends created or with a reason in the report.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { clean, migrationActor, readOld, type IdMap, type Report, type Tx } from "../context.js";

const KIGALI_HOURS = 2;
const D = (n: number | string | null | undefined | Prisma.Decimal) => new Prisma.Decimal(n === null || n === undefined || n === "" ? 0 : n);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
/** Old datetimes are Kigali wall-clock time read as if UTC: put them back in UTC. */
const utc = (d: Date) => new Date(d.getTime() - KIGALI_HOURS * 3600_000);
/** A calendar day's end in Kigali, in UTC: what was recorded up to then belongs to that day. */
const endOfDay = (day: Date) => new Date(Date.parse(`${ymd(day)}T00:00:00Z`) + (24 - KIGALI_HOURS) * 3600_000 - 1);
/** A time on a calendar day: the old time when it falls on that day, else Kigali noon. */
const onDay = (day: Date, time: Date | null) =>
  time && ymd(time) === ymd(day) ? utc(time) : new Date(Date.parse(`${ymd(day)}T12:00:00Z`) - KIGALI_HOURS * 3600_000);

export async function migrateTankDips(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const dips = await readOld<{ guage_id: number; cuve_id: number; duedate: Date; date_created: Date | null; end_guage: number | null; shiftSiteId: number | null; acc_id: number | null; comments: string | null }>(tx,
    "SELECT guage_id, cuve_id, duedate, date_created, end_guage, shiftSiteId, acc_id, comments FROM {old}.tbl_tank_gauge ORDER BY guage_id");
  for (const dip of dips) {
    const table = "tbl_tank_gauge";
    if (await ids.has(table, dip.guage_id)) { report.existing(); continue; }
    const cuveId = await ids.get("tbl_cuve", dip.cuve_id);
    if (!cuveId) { report.reject(table, dip.guage_id, `tank ${dip.cuve_id} was not carried over`); continue; }
    if (dip.end_guage === null || dip.end_guage < 0) { report.reject(table, dip.guage_id, `level ${dip.end_guage} is not a level`); continue; }
    const [shiftSiteId, userId] = await Promise.all([ids.get("tbl_shift_site", dip.shiftSiteId), ids.get("tbl_users", dip.acc_id)]);
    const made = await tx.tankDip.create({
      data: {
        cuveId, day: new Date(`${ymd(dip.duedate)}T00:00:00Z`), shiftSiteId: shiftSiteId ?? null, level: D(dip.end_guage),
        note: clean(dip.comments) ?? null, createdBy: userId ?? actor.id,
        ...(dip.date_created ? { createdAt: utc(dip.date_created) } : {}),
      },
      select: { id: true },
    });
    await ids.set(table, dip.guage_id, "TankDip", made.id, "created");
    report.created();
  }
}

export async function migrateTankReceptions(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const rows = await readOld<{
    trans_id: number; ord_id: number | null; cuve_id: number; qty: number | null; iPrice: number | null; amount: number | null;
    trans_date: Date; comment: string | null; user: number | null; order_no: string | null; poSupp: number | null;
    rec_date: Date | null; sup_name: string | null; plate_no: string | null; driver_name: string | null;
  }>(tx, `
    SELECT p.trans_id, p.ord_id, p.cuve_id, p.qty, p.iPrice, p.amount, p.trans_date, p.comment, p.user,
           r.order_no, r.poSupp, r.rec_date, s.sup_name, car.plate_no, d.driver_name
    FROM {old}.tbl_po_transaction p
    LEFT JOIN {old}.tbl_reg_po r ON r.order_id = p.ord_id
    LEFT JOIN {old}.tbl_supplier s ON s.supplier_id = r.poSupp
    LEFT JOIN {old}.company_cars car ON car.car_id = p.plateId
    LEFT JOIN {old}.tbl_drivers d ON d.driver_id = p.driverId
    WHERE p.cuve_id <> 0
    ORDER BY p.trans_id`);
  for (const row of rows) {
    const table = "tbl_po_transaction";
    if (await ids.has(table, row.trans_id)) { report.existing(); continue; }
    const cuveId = await ids.get("tbl_cuve", row.cuve_id);
    if (!cuveId) { report.reject(table, row.trans_id, `tank ${row.cuve_id} was not carried over`); continue; }
    const qty = D(row.qty);
    if (qty.lessThanOrEqualTo(0)) { report.reject(table, row.trans_id, `quantity ${row.qty} is not a delivery`); continue; }
    const [supplierId, userId] = await Promise.all([ids.get("tbl_supplier", row.poSupp), ids.get("tbl_users", row.user)]);
    const poNumber = clean(row.order_no) ?? (row.ord_id ? `old P.O ${row.ord_id}` : null);
    // A supplier not carried over keeps its old name in the comment; nothing is dropped.
    const comment = [clean(row.comment), !supplierId && row.poSupp ? `supplier (old): ${clean(row.sup_name) ?? row.poSupp}` : null,
      !row.order_no && row.ord_id ? `old P.O ${row.ord_id} no longer in tbl_reg_po` : null].filter(Boolean).join(" · ") || null;
    const at = onDay(row.trans_date, row.rec_date);
    const reception = await tx.orderReception.create({
      data: {
        loadingOrderId: null, cuveId, expectedQty: qty, receivedQty: qty, receivedBy: userId ?? actor.id, status: "received",
        supplierId: supplierId ?? null, poNumber, unitPrice: row.iPrice === null ? null : D(row.iPrice),
        amount: row.amount === null ? null : D(row.amount), driverName: clean(row.driver_name) ?? null, plate: clean(row.plate_no) ?? null,
        deliveredOn: new Date(`${ymd(row.trans_date)}T00:00:00Z`), comment, createdAt: at,
      },
      select: { id: true },
    });
    await tx.cuveTransaction.create({
      data: {
        cuveId, quantity: qty, type: "received", direction: "IN", orderReceptionId: reception.id, createdBy: userId ?? actor.id, createdAt: at,
        note: `Old delivery${poNumber ? ` ${poNumber}` : ""}${row.sup_name ? ` from ${clean(row.sup_name)}` : ""}`.slice(0, 191),
      },
    });
    await ids.set(table, row.trans_id, "OrderReception", reception.id, "created");
    report.created();
  }
}

const LEVELS_DONE = { table: "tank_levels", id: "done" };

export async function migrateTankLevels(tx: Tx, ids: IdMap, report: Report) {
  if (await ids.has(LEVELS_DONE.table, LEVELS_DONE.id)) { report.existing(); return; }
  const actor = await migrationActor(tx);
  const tanks = await readOld<{ cuve_id: number; cuve_name: string | null; site_id: number | null }>(tx,
    "SELECT cuve_id, cuve_name, site_id FROM {old}.tbl_cuve ORDER BY cuve_id");
  for (const tank of tanks) {
    const cuveId = await ids.get("tbl_cuve", tank.cuve_id);
    if (!cuveId) { report.skip("tbl_cuve", tank.cuve_id, `${tank.cuve_name} (site ${tank.site_id}) was not carried over; it has no dip or delivery`); continue; }
    const last = (await readOld<{ guage_id: number; duedate: Date; end_guage: number }>(tx,
      "SELECT guage_id, duedate, end_guage FROM {old}.tbl_tank_gauge WHERE cuve_id = ? ORDER BY duedate DESC, guage_id DESC LIMIT 1", tank.cuve_id))[0];
    const net = async (where: Prisma.CuveTransactionWhereInput) => {
      const sums = await tx.cuveTransaction.groupBy({ by: ["direction"], where: { cuveId, ...where }, _sum: { quantity: true } });
      return sums.reduce((n, s) => (s.direction === "IN" ? n.plus(s._sum.quantity ?? 0) : n.minus(s._sum.quantity ?? 0)), D(0));
    };
    if (!last) {
      const cuve = await tx.tblCuve.findUniqueOrThrow({ where: { id: cuveId }, select: { name: true, balance: true } });
      report.skip("tbl_cuve", tank.cuve_id, `${cuve.name}: no dip in the old system; balance left at ${cuve.balance} (its recorded history nets ${await net({})} L)`);
      continue;
    }
    const cutoff = endOfDay(last.duedate);
    const recorded = await net({ createdAt: { lte: cutoff } });
    const gap = D(last.end_guage).minus(recorded);
    if (!gap.isZero()) {
      await tx.cuveTransaction.create({
        data: {
          cuveId, quantity: gap.abs(), type: "adjusted", direction: gap.isNegative() ? "OUT" : "IN", createdBy: actor.id, createdAt: cutoff,
          note: `Opening level: last old dip ${ymd(last.duedate)} = ${last.end_guage} L; old recorded history gave ${recorded} L`.slice(0, 191),
        },
      });
    }
    const balance = await net({});
    await tx.tblCuve.update({ where: { id: cuveId }, data: { balance } });
    report.created();
    const after = balance.minus(D(last.end_guage));
    if (!after.isZero()) {
      report.skips.push({ table: "tbl_tank_gauge", oldId: String(last.guage_id), reason: `NOTE: ${after} L moved after the last dip (${ymd(last.duedate)}); balance ${balance} L` });
    }
    if (Date.now() - last.duedate.getTime() > 7 * 24 * 3600_000) {
      report.skips.push({ table: "tbl_tank_gauge", oldId: String(last.guage_id), reason: `CHECK: last dip is old (${ymd(last.duedate)})` });
    }
  }
  await ids.set(LEVELS_DONE.table, LEVELS_DONE.id, "TblCuve", "*", "created");
}
