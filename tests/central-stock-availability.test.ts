import { describe, expect, it } from "vitest";
import { remainingOnReceipt } from "../src/modules/central-stock/central-stock.repository.js";
import { centralStockReportQuerySchema } from "../src/modules/central-stock/central-stock.schema.js";

describe("central stock availability", () => {
  it("is received and reconciled in, less sold and reconciled out", () => {
    expect(remainingOnReceipt([
      { type: "received", quantity: "30000" }, { type: "reconcilliationIn", quantity: 12.5 },
      { type: "saleOut", quantity: 20000 }, { type: "reconcilliationOut", quantity: "2.5" },
    ])).toBe(10010);
  });

  it("treats a receipt sold to the litre as finished, float dust included", () => {
    expect(remainingOnReceipt([{ type: "received", quantity: 0.3 }, { type: "saleOut", quantity: 0.1 }, { type: "saleOut", quantity: 0.2 }])).toBe(0);
    expect(remainingOnReceipt([])).toBe(0);
  });

  it("accepts available, finished and all only", () => {
    for (const availability of ["available", "finished", "all"]) {
      expect(centralStockReportQuerySchema.safeParse({ availability }).success).toBe(true);
    }
    expect(centralStockReportQuerySchema.safeParse({ availability: "open" }).success).toBe(false);
  });
});
