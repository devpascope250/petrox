import { describe, expect, it } from "vitest";
import { Prisma } from "../prisma/generated/prisma/client.js";
import type { AuthUser } from "../src/shared/auth/context-user.js";
import { assertHeadOffice } from "../src/modules/b2b/b2b.service.js";
import { createB2BOrderSchema, quotationSchema } from "../src/modules/b2b/b2b.schema.js";
import { createCentralStockOrderSchema } from "../src/modules/central stock Orders/order.schema.js";

const ID = "7c1f5a40-0f0e-4f7a-9d2a-1b2c3d4e5f60";
const line = { itemId: ID, unitId: ID, quantity: 1000 };
const actor = (position: AuthUser["position"]): AuthUser => ({
  userId: ID, position, roleId: "role", role: "Role", permissions: [], siteId: null, clientId: null,
});

describe("quotations", () => {
  it("may leave the price out", () => {
    expect(quotationSchema.parse({ clientId: ID, dateDone: "2026-11-30", lines: [line] }).lines[0]?.unitPrice).toBeUndefined();
  });

  it("asks for the currency once any line has a price", () => {
    expect(() => quotationSchema.parse({ clientId: ID, dateDone: "2026-11-30", lines: [{ ...line, unitPrice: 1.2 }] })).toThrow();
    expect(quotationSchema.parse({ clientId: ID, dateDone: "2026-11-30", currencyCode: "usd", lines: [{ ...line, unitPrice: 1.2 }] }).currencyCode)
      .toBe("USD");
  });

  it("refuses the same product twice", () => {
    expect(() => quotationSchema.parse({ clientId: ID, dateDone: "2026-11-30", lines: [line, line] })).toThrow();
  });
});

describe("B2B orders", () => {
  const reExport = {
    quotationId: ID, type: "reExport", truckPlate: "rab123f", trailerPlate: "tr-884",
    driverName: "Jean Habimana", driverPhone: "0788555111", sealsCount: 6, destinationCountry: "DRC", customsDocumentNo: "EX-1",
  };

  it("makes a re-export name its truck, trailer, driver, seals, destination and customs document", () => {
    const issues = createB2BOrderSchema.safeParse({ quotationId: ID, type: "reExport" }).error?.issues ?? [];
    expect(issues.map((issue) => issue.path[0]).sort()).toEqual([
      "customsDocumentNo", "destinationCountry", "driverName", "driverPhone", "sealsCount", "trailerPlate", "truckPlate",
    ]);
    expect(createB2BOrderSchema.parse(reExport)).toMatchObject({ truckPlate: "RAB123F", trailerPlate: "TR-884" });
  });

  it("refuses a truck on a transfer, which changes owner in the depot", () => {
    expect(createB2BOrderSchema.safeParse({ quotationId: ID, type: "transfer" }).success).toBe(true);
    expect(createB2BOrderSchema.safeParse({ quotationId: ID, type: "transfer", truckPlate: "RAB123F" }).success).toBe(false);
    // Its truck is the one the fuel came in on, read from the receipt's nomination.
    expect(createB2BOrderSchema.safeParse({ quotationId: ID, type: "transfer", sealsCount: 4 }).success).toBe(false);
  });

  it("is head office's: a station account is refused", () => {
    expect(() => assertHeadOffice(actor("siteManager"))).toThrow(expect.objectContaining({ statusCode: 403 }));
    expect(() => assertHeadOffice(actor("superAdmin"))).not.toThrow();
  });
});

describe("the stockout page", () => {
  it("no longer raises a B2B order", () => {
    const order = { itemId: ID, quantity: 100, unitPrice: 1, createdBy: ID, siteId: ID };
    expect(createCentralStockOrderSchema.safeParse({ ...order, orderType: "b2b" }).success).toBe(false);
    expect(createCentralStockOrderSchema.parse(order).orderType).toBe("internal");
  });
});

describe("approving a B2B order", () => {
  const OTHER = "8d2e1f75-6254-4a17-ad5f-9bf77a98a6ab";
  it("names the receipts every line is taken from — none is picked for it", async () => {
    const { approveB2BOrderSchema } = await import("../src/modules/b2b/b2b.schema.js");
    expect(approveB2BOrderSchema.safeParse({}).success).toBe(false);
    expect(approveB2BOrderSchema.safeParse({ lines: [{ lineId: ID, picks: [] }] }).success).toBe(false);
    // One line from two receipts is the point.
    expect(approveB2BOrderSchema.safeParse({ lines: [{ lineId: ID, picks: [
      { centralStockId: ID, clearance: "cleared", quantity: 15000 },
      { centralStockId: OTHER, clearance: "uncleared", quantity: 5000 }] }] }).success).toBe(true);
    expect(approveB2BOrderSchema.safeParse({ lines: [{ lineId: ID, picks: [
      { centralStockId: ID, clearance: "cleared", quantity: 0 }] }] }).success).toBe(false);
    // The pool is part of the pick: a receipt's cleared and uncleared litres are different fuel to sell.
    expect(approveB2BOrderSchema.safeParse({ lines: [{ lineId: ID, picks: [
      { centralStockId: ID, quantity: 100 }] }] }).success).toBe(false);
  });
});

describe("B2B authorizers", () => {
  const ROLE = "8d2e1f75-6254-4a17-ad5f-9bf77a98a6ab";
  it("signs Transfer, Re-Export or both — never neither", async () => {
    const { authorizerSchema } = await import("../src/modules/central stock Orders/authorizer.schema.js");
    expect(authorizerSchema.safeParse({ type: "B2B_ORDER", roleId: ROLE, levels: 1 }).success).toBe(false);
    expect(authorizerSchema.parse({ type: "B2B_ORDER", roleId: ROLE, levels: 2, forReExport: true }))
      .toMatchObject({ forTransfer: false, forReExport: true, levels: 2 });
  });

  it("leaves a loading-order authorizer as it was", async () => {
    const { authorizerSchema } = await import("../src/modules/central stock Orders/authorizer.schema.js");
    expect(authorizerSchema.parse({ roleId: ROLE, forTransfer: true }))
      .toMatchObject({ type: "LOADING_ORDER", forTransfer: false, forReExport: false });
  });
});

describe("paying a quotation", () => {
  const load = () => import("../src/modules/b2b/quotation-payments.js");
  const line = (total: number | null) => ({ totalPrice: total === null ? null : new Prisma.Decimal(total) });
  const row = (kind: string, status: string, amount: number) => ({ kind, status, amount: new Prisma.Decimal(amount) });

  it("covers the total with payments and approved credit only", async () => {
    const { paymentSummary } = await load();
    const summary = paymentSummary([line(17700)], [
      row("payment", "recorded", 10000), row("credit", "pendingApproval", 7700),
      row("payment", "cancelled", 500), row("creditRepayment", "recorded", 0.01),
    ]);
    expect(summary).toMatchObject({ total: 17700, paid: 10000, creditPending: 7700, remaining: 7700, open: 0 });
  });

  it("counts a repayment against what is owed, never towards the total again", async () => {
    const { paymentSummary } = await load();
    const summary = paymentSummary([line(17700)], [
      row("payment", "recorded", 10000), row("credit", "approved", 7700), row("creditRepayment", "recorded", 5000),
    ]);
    expect(summary).toMatchObject({ remaining: 0, owed: 2700, repaid: 5000 });
  });

  it("has no total while a line is unpriced", async () => {
    const { paymentSummary } = await load();
    expect(paymentSummary([line(100), line(null)], []).total).toBeNull();
  });

  it("asks a credit for its due date, and a payment for its mode", async () => {
    const { quotationPaymentSchema } = await load();
    expect(quotationPaymentSchema.safeParse({ kind: "credit", amount: 10, paidOn: "2026-12-01" }).success).toBe(false);
    expect(quotationPaymentSchema.safeParse({ kind: "credit", amount: 10, paidOn: "2026-12-01", dueDate: "2026-11-01" }).success).toBe(false);
    expect(quotationPaymentSchema.safeParse({ kind: "payment", amount: 10, paidOn: "2026-12-01" }).success).toBe(false);
    expect(quotationPaymentSchema.safeParse({ kind: "payment", modeId: ID, amount: "10", paidOn: "2026-12-01", reference: "" }).success).toBe(true);
  });
});
