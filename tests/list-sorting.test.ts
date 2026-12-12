import { describe, expect, it } from "vitest";
import { orderByOf, sortQuerySchema } from "../src/shared/pagination/index.js";

/** A list sorts only on the columns it allows, and keeps its own order behind. */
describe("list sorting", () => {
  type Order = Record<string, unknown>;
  const allowed: Record<string, (dir: "asc" | "desc") => Order> = { amount: (dir) => ({ amount: dir }), site: (dir) => ({ site: { name: dir } }) };
  const fallback: Order[] = [{ day: "desc" }];

  it("puts the asked column first, then the list's own order", () => {
    expect(orderByOf({ sortBy: "site", sortDir: "desc" }, allowed, fallback)).toEqual([{ site: { name: "desc" } }, { day: "desc" }]);
    expect(orderByOf({ sortBy: "amount" }, allowed, fallback)).toEqual([{ amount: "asc" }, { day: "desc" }]);
  });

  it("ignores a column the list does not allow, and nothing asked", () => {
    expect(orderByOf({ sortBy: "passwordHash", sortDir: "asc" }, allowed, fallback)).toEqual(fallback);
    expect(orderByOf({ sortBy: "toString" }, allowed, fallback)).toEqual(fallback);
    expect(orderByOf({}, allowed, fallback)).toEqual(fallback);
  });

  it("refuses a direction that is not asc or desc", () => {
    expect(sortQuerySchema.safeParse({ sortDir: "sideways" }).success).toBe(false);
  });
});
