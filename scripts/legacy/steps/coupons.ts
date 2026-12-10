/**
 * Coupons clients still hold → ClientCoupon, so they can be redeemed in the new
 * app with the same printed code or QR token.
 *
 * Old: tbl_con_coupons, one row per printed coupon; status 9 = redeemed,
 * status 3 = issued. An issued coupon with a validation (tbl_validate_coupons)
 * is spent too — but only a validation by the coupon's own client on or after
 * the day it was issued: the coupon ids were reused after testing, so older
 * test validations (Sep 2025, another client) point at real, unused coupons.
 * Those test validations are ignored and listed; the coupons come over.
 * Old plans had no expiry, so the plans made from them never expire. What's left — issued, never validated — is carried over:
 * unused, its full amount remaining, under a CouponPlan made from its old plan.
 * Redeemed coupons are history and stay in the old system.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { clean, readOld, type IdMap, type Report, type Tx } from "../context.js";

export async function migrateCoupons(tx: Tx, ids: IdMap, report: Report) {
  for (const p of await readOld<{ plan_id: number; plan_amount: number; no_coupons: number; sts_plan: number }>(tx,
    "SELECT plan_id, plan_amount, no_coupons, sts_plan FROM {old}.tbl_plan ORDER BY plan_id")) {
    if (await ids.has("tbl_plan", p.plan_id)) { report.existing(); continue; }
    const made = await tx.couponPlan.create({
      data: { name: `Old plan ${p.plan_id} (${p.no_coupons} × ${p.plan_amount})`, number: Number(p.no_coupons) || 1,
        amount: new Prisma.Decimal(p.plan_amount ?? 0), status: p.sts_plan === 1 ? "active" : "inactive" },
      select: { id: true },
    });
    await ids.set("tbl_plan", p.plan_id, "CouponPlan", made.id, "created");
    report.created();
  }

  const coupons = await readOld<{ con_cpon_id: number; client_id: number; cpo_code: string | null; con_token: string | null; planId: number; cpodate: Date | null; print_date: Date | null; export: number | null; coupon_amount: number }>(tx, `
    SELECT c.con_cpon_id, c.client_id, c.cpo_code, c.con_token, c.planId, c.cpodate, c.print_date, c.export, c.coupon_amount
    FROM {old}.tbl_con_coupons c
    WHERE c.cpon_status = 3
    ORDER BY c.con_cpon_id`);
  // A real validation: the coupon's own client, not before it was issued.
  const validations = await readOld<{ ptck_id: number; con_cpon: number; client_id: number; dueDate: Date | null; ticket_amount: number | null }>(tx,
    "SELECT ptck_id, con_cpon, client_id, dueDate, ticket_amount FROM {old}.tbl_validate_coupons");
  const byCoupon = new Map<number, typeof validations>();
  for (const v of validations) byCoupon.set(v.con_cpon, [...(byCoupon.get(v.con_cpon) ?? []), v]);
  const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "");
  const seen = new Set<string>();
  for (const c of coupons) {
    const table = "tbl_con_coupons";
    if (await ids.has(table, c.con_cpon_id)) { report.existing(); continue; }
    const tried = byCoupon.get(c.con_cpon_id) ?? [];
    const real = tried.filter((v) => v.client_id === c.client_id && (!c.cpodate || ymd(v.dueDate) >= ymd(c.cpodate)));
    if (real.length) { report.skip(table, c.con_cpon_id, `issued but already validated (${real.length}×, last ${ymd(real.at(-1)!.dueDate)}): spent, stays in the old system`); continue; }
    for (const v of tried) {
      report.skip("tbl_validate_coupons", v.ptck_id, `test validation ignored: client ${v.client_id} on ${ymd(v.dueDate)}, but coupon ${c.cpo_code} belongs to client ${c.client_id}, issued ${ymd(c.cpodate)}`);
    }
    const [clientId, planId] = await Promise.all([ids.get("tbl_clients", c.client_id), ids.get("tbl_plan", c.planId)]);
    if (!clientId) { report.reject(table, c.con_cpon_id, `coupon of ${c.coupon_amount} for client ${c.client_id}, who was not carried over`); continue; }
    if (!planId) { report.reject(table, c.con_cpon_id, `plan ${c.planId} was not carried over`); continue; }
    const code = clean(c.cpo_code)?.toUpperCase() ?? `OLD-${c.con_cpon_id}`;
    if (seen.has(code) || (await tx.clientCoupon.findUnique({ where: { code }, select: { id: true } }))) {
      report.reject(table, c.con_cpon_id, `code ${code} is already on another coupon`); continue;
    }
    seen.add(code);
    const amount = new Prisma.Decimal(c.coupon_amount ?? 0);
    const made = await tx.clientCoupon.create({
      data: {
        couponPlanId: planId, clientId, code, token: clean(c.con_token) ?? code, export: c.export === 1, amount, remainingAmount: amount,
        generatedAt: c.cpodate ?? new Date(), printedAt: c.print_date, status: c.print_date ? "printed" : "available", usage: "unused",
      },
      select: { id: true },
    });
    await ids.set(table, c.con_cpon_id, "ClientCoupon", made.id, "created");
    report.created();
  }
}
