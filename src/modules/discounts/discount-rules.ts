import { Prisma, type DiscountType, type DiscountUnit, type PrismaClient } from "../../../prisma/generated/prisma/client.js";

type Db = PrismaClient | Prisma.TransactionClient;

/** Two decimals: what the money columns hold, so nothing is rounded away silently. */
const money = (value: number | string | Prisma.Decimal) => new Prisma.Decimal(value).toDecimalPlaces(2);

/**
 * A discount's rate — a `fixed` discount's `value`, a `ranging` tier's `rate` —
 * is counted in the discount's `unit`:
 *
 * - `percent`: a share of what the sale is worth, `grossAmount × rate ÷ 100`;
 * - `perLitre`: francs off each litre, `quantity × rate` (the old system's
 *   client discount: TRINITY 60 RWF/L stays 60 RWF/L whatever the price).
 *
 * Either way rounded to the two decimals the money columns hold, and never
 * more than the sale itself. A percentage, for example:
 *
 *     11.34 litres × 1,764 = 20,003.76 gross
 *     20,003.76 × 10% ....... 2,000.38 off  (2,000.376 rounded)
 *     ....................... 18,003.38 to collect
 *
 * The litres only decide **which** tier a `ranging` discount gives; they are
 * not multiplied by the rate.
 */
export type SaleDiscount = {
  discountId: string;
  type: DiscountType;
  unit: DiscountUnit;
  /** The rate, in `unit`, as it stood when the sale was priced. */
  rate: Prisma.Decimal;
  /** `grossAmount × rate ÷ 100` or `quantity × rate`, never more than the sale itself. */
  amount: Prisma.Decimal;
  /** The volume tier that gave it, for a `ranging` discount. */
  tier: { id: string; from: Prisma.Decimal; to: Prisma.Decimal } | null;
};

/**
 * What a sale is worth, and the discount recorded against it.
 *
 * 🔴 **A discount is recorded, not deducted.** The customer pays what the pump
 * shows; `discountAmount` is written down beside it, to be settled or claimed
 * later. So `amount` — what is collected, what the payments must add up to and
 * what a card is charged — **is the same figure as `grossAmount`**. Both names
 * are kept because a receipt shows the two separately, and because a sale
 * recorded before this rule changed still has an `amount` net of its discount.
 */
export type DiscountedSale = {
  grossAmount: Prisma.Decimal;
  /** Recorded against the sale, never taken off what is collected. */
  discountAmount: Prisma.Decimal;
  /** What the customer owes — the full gross. */
  amount: Prisma.Decimal;
  discount: SaleDiscount | null;
};

const candidateSelect = {
  id: true, type: true, unit: true, value: true, clientId: true, siteId: true, createdAt: true,
} satisfies Prisma.DiscountSelect;

/**
 * The discounts in force for a sale: active, within their validity dates, at
 * this site or company-wide (`siteId` empty), and for this client or for
 * everyone (`clientId` empty). A sale with no client — a walk-in paying cash
 * at the pump — never picks up a discount written for one.
 *
 * A `ranging` discount brings its tiers for this site, active ones only.
 */
export async function discountsInForce(db: Db, where: { siteId: string; clientId?: string | null; at?: Date }) {
  const now = where.at ?? new Date();
  return db.discount.findMany({
    where: {
      status: "active",
      validFrom: { lte: now },
      validTo: { gte: now },
      AND: [
        { OR: [{ siteId: null }, { siteId: where.siteId }] },
        { OR: [{ clientId: null }, ...(where.clientId ? [{ clientId: where.clientId }] : [])] },
      ],
    },
    select: {
      ...candidateSelect,
      rangingDiscounts: {
        where: { status: "active", siteId: where.siteId },
        select: { id: true, from: true, to: true, rate: true },
      },
    },
    orderBy: { createdAt: "desc" },
  });
}

type Candidate = Awaited<ReturnType<typeof discountsInForce>>[number];

/**
 * The percentage one discount gives on this quantity: a `fixed` discount's own
 * value, or the rate of the volume tier the quantity falls in. `null` when a
 * ranging discount has no tier for this volume.
 *
 * A tier runs from `from` to `to` **inclusive at both ends**, so no volume
 * falls between two bands. Bands are written adjacent (0–100, then 100–200),
 * which leaves their shared bound in both; the higher band takes it — buying
 * exactly 100 litres earns the 100-and-over rate.
 */
function rateOf(discount: Candidate, quantity: Prisma.Decimal) {
  if (discount.type === "fixed") return { rate: discount.value, tier: null };
  const tiers = discount.rangingDiscounts
    .filter((range) => quantity.greaterThanOrEqualTo(range.from) && quantity.lessThanOrEqualTo(range.to))
    .sort((left, right) => right.from.comparedTo(left.from));
  const tier = tiers[0];
  return tier ? { rate: tier.rate, tier: { id: tier.id, from: tier.from, to: tier.to } } : null;
}

/**
 * The one discount a sale gets, out of everything in force for it: **the best
 * for the customer, never several added together**. A client's own negotiated
 * rate and a volume promotion open to everyone can both qualify, and stacking
 * them would give away a discount nobody agreed to; the larger one wins, and
 * a client's own rate wins a tie.
 */
export function bestDiscount(discounts: Candidate[], quantity: Prisma.Decimal, grossAmount: Prisma.Decimal): SaleDiscount | null {
  let best: SaleDiscount | null = null;
  let bestIsClients = false;
  for (const discount of discounts) {
    const found = rateOf(discount, quantity);
    if (!found || found.rate.lessThanOrEqualTo(0)) continue;
    // Never more than the whole sale: a rate written too high would otherwise hand money back.
    const raw = discount.unit === "perLitre" ? quantity.times(found.rate) : grossAmount.times(found.rate).dividedBy(100);
    const amount = Prisma.Decimal.min(money(raw), grossAmount);
    if (amount.lessThanOrEqualTo(0)) continue;
    const better = !best
      || amount.greaterThan(best.amount)
      || (amount.equals(best.amount) && discount.clientId !== null && !bestIsClients);
    if (better) {
      best = { discountId: discount.id, type: discount.type, unit: discount.unit, rate: found.rate, amount, tier: found.tier };
      bestIsClients = discount.clientId !== null;
    }
  }
  return best;
}

/**
 * What a sale comes to, and the discount in force for it: the gross the pump
 * shows (`quantity × unitPrice`), the discount **recorded** against it, and
 * what is collected — which is the gross, because a discount is not deducted.
 *
 * The figures are returned to be **copied onto the sale** — `discountRate` and
 * `discountAmount` — so editing or retiring a discount later cannot rewrite
 * what was recorded for a sale already made.
 */
export async function priceWithDiscount(db: Db, input: {
  siteId: string;
  clientId?: string | null;
  quantity: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  at?: Date;
}): Promise<DiscountedSale> {
  const grossAmount = money(input.quantity.times(input.unitPrice));
  const discount = bestDiscount(await discountsInForce(db, input), input.quantity, grossAmount);
  const discountAmount = discount?.amount ?? new Prisma.Decimal(0);
  // `amount` is the gross: the discount is written down, not taken off.
  return { grossAmount, discountAmount, amount: grossAmount, discount };
}

/** The discount columns a sale carries, from what `priceWithDiscount` worked out. */
export function discountColumns(priced: DiscountedSale) {
  return {
    discountId: priced.discount?.discountId ?? null,
    discountRate: money(priced.discount?.rate ?? 0),
    discountUnit: priced.discount?.unit ?? "percent",
    discountAmount: money(priced.discountAmount),
  };
}

/** A discount as a POS or a screen reads it: plain numbers, with the tier that gave it. */
export function presentDiscount(priced: DiscountedSale) {
  return {
    grossAmount: Number(priced.grossAmount),
    discountAmount: Number(priced.discountAmount),
    amount: Number(priced.amount),
    discount: priced.discount && {
      id: priced.discount.discountId,
      type: priced.discount.type,
      unit: priced.discount.unit,
      rate: Number(priced.discount.rate),
      amount: Number(priced.discount.amount),
      tier: priced.discount.tier && {
        id: priced.discount.tier.id, from: Number(priced.discount.tier.from), to: Number(priced.discount.tier.to),
      },
    },
  };
}
