import { describe, expect, it } from "vitest";
import { movementAction } from "../src/modules/central-stock/movement-action.js";

const order = (type: string) => ({ orderType: "b2b" as const, site: null, b2bOrderLine: { order: { type, orderNo: "B2B-2026-0009", client: { name: "Example Fuels" }, supplier: null } } });

describe("central stock movement action", () => {
  it("names a receipt by its kind", () => {
    expect(movementAction("received", { centralStock: { receiptType: "transfer", supplier: { name: "Depot Partner" } } as never }))
      .toEqual({ action: "transferIn", actionLabel: "Transferred in", actionDetail: "Depot Partner" });
    expect(movementAction("received", { centralStock: { receiptType: "borrow", supplier: null } as never }).actionLabel).toBe("Borrowed");
    expect(movementAction("received", { centralStock: { receiptType: "recovery", supplier: null } as never }).actionLabel).toBe("Loan recovered");
    expect(movementAction("received", { centralStock: { receiptType: null, supplier: null } as never }).actionLabel).toBe("Received");
  });
  it("names a draw by its B2B order, or as a stock out to a site", () => {
    expect(movementAction("saleOut", { draw: order("transfer") as never }))
      .toEqual({ action: "transferOut", actionLabel: "Transferred out", actionDetail: "B2B-2026-0009 · Example Fuels" });
    expect(movementAction("saleOut", { draw: order("lend") as never }).actionLabel).toBe("Lent");
    expect(movementAction("saleOut", { draw: { orderType: "internal", site: { name: "Station A" }, b2bOrderLine: null } as never }))
      .toEqual({ action: "stockOut", actionLabel: "Stock out", actionDetail: "Station A" });
    expect(movementAction("saleOut", { draw: null }).actionLabel).toBe("Sold out");
    expect(movementAction("reconcilliationIn", {}).actionLabel).toBe("Reconciled in");
  });
});
