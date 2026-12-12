import { describe, expect, it } from "vitest";
import { orderByOf, registerSortableModels, sortableModelsKnown, sortedBy, sortQuerySchema } from "../src/shared/pagination/index.js";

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

describe("sorting by a schema path", () => {
  const fallback = [{ createdAt: "desc" }];
  it("knows the models (Prisma still keeps them where we read them)", async () => {
    const { PrismaClient } = await import("../prisma/generated/prisma/client.js");
    registerSortableModels(new PrismaClient());
    expect(sortableModelsKnown()).toBe(true);
  });

  it("sorts by a column of the row, or of a record it belongs to", () => {
    expect(sortedBy("Expense", { sortBy: "amount", sortDir: "desc" }, fallback)).toEqual([{ amount: "desc" }, ...fallback]);
    expect(sortedBy("Expense", { sortBy: "site.name" }, fallback)).toEqual([{ site: { name: "asc" } }, ...fallback]);
    expect(sortedBy("TankDip", { sortBy: "cuve.site.name" }, fallback)).toEqual([{ cuve: { site: { name: "asc" } } }, ...fallback]);
    expect(sortedBy("LubBaySale", { sortBy: "lines._count", sortDir: "desc" }, fallback)).toEqual([{ lines: { _count: "desc" } }, ...fallback]);
    expect(sortedBy("LubBaySale", { sortBy: "site._count" }, fallback)).toEqual(fallback);
  });

  it("keeps the list's own order for anything it cannot or must not sort by", () => {
    for (const sortBy of ["passwordHash", "nope", "site", "site.nope", "creator.passwordHash", "a.b.c.d", "toString", "__proto__"]) {
      expect(sortedBy(sortBy.startsWith("creator") ? "Expense" : "User", { sortBy }, fallback)).toEqual(fallback);
    }
    expect(sortedBy("Expense", {}, fallback)).toEqual(fallback);
  });
});
