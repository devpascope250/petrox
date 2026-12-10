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

/** Old clients whose coupons were tests: dropped, each listed with this reason. */
const TEST_COUPON_CLIENTS = new Map<number, string>([
  [107, "Itec Ltd (the developer): its coupons were for testing (the user, 2026-12-10)"],
]);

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
    if (TEST_COUPON_CLIENTS.has(c.client_id)) { report.skip(table, c.con_cpon_id, `${c.coupon_amount}: ${TEST_COUPON_CLIENTS.get(c.client_id)}`); continue; }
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

/**
 * What is left of a partly used coupon. The old system wrote the rest of a
 * coupon validated for less than its value as a new row in tbl_coupon_balance,
 * with its own code. Each comes over as a ClientCoupon with that code, its face
 * value (used + left, from the validation that left it) and the left part as
 * what remains — partly used, as the new model keeps it — under one inactive
 * plan "Old coupon remainders" (old remainders had no plan).
 *
 * Not carried, each with its reason: a row with nothing left (the old system
 * wrote one per validation), and a row whose code is a coupon of
 * tbl_con_coupons (a copy of that coupon, not a remainder: it would count twice).
 */
export async function migrateCouponRemainders(tx: Tx, ids: IdMap, report: Report) {
  const table = "tbl_coupon_balance";
  const rows = await readOld<{ cpo_id: number; parent_id: number | null; client_id: number; cpo_code: string | null; con_token: string | null; cpodate: Date | null; export: number | null; coupon_amount: number }>(tx,
    "SELECT cpo_id, parent_id, client_id, cpo_code, con_token, cpodate, export, coupon_amount FROM {old}.tbl_coupon_balance ORDER BY cpo_id");
  const couponCodes = new Set((await readOld<{ cpo_code: string }>(tx, "SELECT cpo_code FROM {old}.tbl_con_coupons WHERE cpo_code IS NOT NULL")).map((c) => c.cpo_code.trim().toUpperCase()));
  let planId: string | undefined;
  for (const r of rows) {
    if (await ids.has(table, r.cpo_id)) { report.existing(); continue; }
    const left = new Prisma.Decimal(r.coupon_amount ?? 0);
    if (left.lessThanOrEqualTo(0)) { report.skip(table, r.cpo_id, "nothing left on it (the old system wrote one per validation)"); continue; }
    if (TEST_COUPON_CLIENTS.has(r.client_id)) { report.skip(table, r.cpo_id, `${left} left: ${TEST_COUPON_CLIENTS.get(r.client_id)}`); continue; }
    const code = clean(r.cpo_code)?.toUpperCase() ?? `OLD-REST-${r.cpo_id}`;
    if (couponCodes.has(code)) { report.skip(table, r.cpo_id, `${left} under code ${code}, which is coupon ${code} itself (already redeemed or carried): a copy, not a remainder`); continue; }
    const clientId = await ids.get("tbl_clients", r.client_id);
    if (!clientId) { report.reject(table, r.cpo_id, `${left} left for client ${r.client_id}, who was not carried over`); continue; }
    if (await tx.clientCoupon.findUnique({ where: { code }, select: { id: true } })) { report.reject(table, r.cpo_id, `code ${code} is already on another coupon`); continue; }
    // Face value: what the validation that left this used plus what it left.
    const origin = (await readOld<{ ticket_amount: number | null; restAMT: number | null }>(tx,
      "SELECT ticket_amount, restAMT FROM {old}.tbl_validate_coupons WHERE ref = ? AND restAMT = ? ORDER BY ptck_id DESC LIMIT 1", r.cpo_code, r.coupon_amount))[0];
    const face = origin ? new Prisma.Decimal(origin.ticket_amount ?? 0).plus(origin.restAMT ?? 0) : left;
    planId ??= (await tx.couponPlan.findFirst({ where: { name: "Old coupon remainders" }, select: { id: true } }))?.id
      ?? (await tx.couponPlan.create({ data: { name: "Old coupon remainders", number: 1, amount: 0, status: "inactive" }, select: { id: true } })).id;
    const made = await tx.clientCoupon.create({
      data: {
        couponPlanId: planId, clientId, code, token: clean(r.con_token) ?? code, export: r.export === 1,
        amount: face, remainingAmount: left, generatedAt: r.cpodate ?? new Date(), status: "available",
        usage: face.greaterThan(left) ? "partiallyUsed" : "unused",
      },
      select: { id: true },
    });
    await ids.set(table, r.cpo_id, "ClientCoupon", made.id, "created");
    report.created();
  }
}
