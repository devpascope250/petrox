import { describe, expect, it } from "vitest";
import { Prisma } from "../prisma/generated/prisma/client.js";
import { bayCreditOf, bayLineOf, type BaySale } from "../src/modules/client-invoices/bay-credit.js";

const D = (v: number) => new Prisma.Decimal(v);
const line = (name: string, quantity: number, unitPrice: number, isService = false, code = "LT") =>
  ({ quantity: D(quantity), unitPrice: D(unitPrice), total: D(quantity * unitPrice), isService, item: { name }, itemUnit: { unit: { code } } });
const sale = (over: Partial<BaySale> = {}): BaySale => ({
  id: "s1", saleNo: "BS-2026-0001", saleDate: new Date("2026-12-10T00:00:00Z"), plate: "RAA000A", total: D(30000), discount: D(0),
  site: { name: "TEST BAY" }, lines: [line("TEST OIL 1L", 3, 10000)], payments: [], ...over,
} as BaySale);

describe("bay credit on a client invoice", () => {
  it("bills what was left unpaid, the sale's discount kept apart", () => {
    const s = sale({ total: D(30000), discount: D(2000), payments: [{ amount: D(8000) }] as BaySale["payments"] });
    expect(Number(bayCreditOf(s).credit)).toBe(20000);
    const l = bayLineOf(s);
    expect(l.kind).toBe("bay");
    expect(Number(l.amount) - Number(l.discount)).toBe(20000);
    expect(l.product).toContain("8,000 paid at the bay");
    expect(Number(l.quantity)).toBe(3);
    expect(Number(l.unitPrice)).toBe(10000);
  });
  it("never owes below zero", () => {
    expect(Number(bayCreditOf(sale({ payments: [{ amount: D(40000) }] as BaySale["payments"] })).credit)).toBe(0);
  });
  it("a sale of services only is a service line", () => {
    expect(bayLineOf(sale({ total: D(5000), lines: [line("TEST WASH", 1, 5000, true, "PC")] })).kind).toBe("service");
  });
  it("several lines are named in one, counted as one", () => {
    const l = bayLineOf(sale({ total: D(35000), lines: [line("TEST OIL 1L", 3, 10000), line("TEST WASH", 1, 5000, true, "PC")] }));
    expect(l.kind).toBe("bay");
    expect(l.product).toBe("BS-2026-0001: TEST OIL 1L ×3 LT, TEST WASH ×1");
    expect(Number(l.quantity)).toBe(1);
    expect(Number(l.unitPrice)).toBe(35000);
  });
});
