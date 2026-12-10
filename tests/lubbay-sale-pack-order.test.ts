import { describe, expect, it } from "vitest";
import { bottleOf, salePackOrder } from "../src/modules/lubbay/lubbay-shared.js";

// QUARTZ 5000 SL 20W50: sold per litre, stocked on two cartons of different bottles.
const LT = { id: "lt", factorialValue: 1, unit: { code: "LT" } };
const ONE = { id: "12x1", factorialValue: 12, unit: { code: "12X1L" } };
const FOUR = { id: "3x4", factorialValue: 12, unit: { code: "3X4L" } };
const units = [LT, ONE, FOUR];
const order = (own: string, need: number) => salePackOrder(own, need, units).map((u) => u.id);

describe("bay sale: which pack a sale draws on (rule of 2026-12-10)", () => {
  it("reads a bottle off the pack code", () => {
    expect(bottleOf(FOUR)).toBe(4);
    expect(bottleOf(ONE)).toBe(1);
    expect(bottleOf({ factorialValue: 8000, unit: { code: "16X500ML" } })).toBe(500);
    expect(bottleOf(LT)).toBe(1);
  });

  it("4 L goes to the can that holds 4 L", () => {
    expect(order("lt", 4)).toEqual(["lt", "3x4", "12x1"]);
  });

  it("2.8 L is no whole bottle: the small bottles first, the rest from the 4 L can", () => {
    expect(order("lt", 2.8)).toEqual(["lt", "12x1", "3x4"]);
  });

  it("a line typed on a pack takes from that pack first", () => {
    // LT stays in the list but holds nothing on an item with packs, so it gives nothing.
    expect(order("12x1", 4)).toEqual(["12x1", "3x4", "lt"]);
  });
});
