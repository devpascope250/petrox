import { describe, expect, it } from "vitest";
import {
  approvalTypes, b2bClientBodySchema, b2bPaymentBodySchema, b2bQuotationBodySchema, b2bQuotationStatusSchema, returnBodySchema,
} from "../src/modules/lubbay/lubbay.schema.js";

const ID = "7c1f5a40-0f0e-4f7a-9d2a-1b2c3d4e5f60";

describe("transfer returns", () => {
  it("names the transfer, a reason and at least one line", () => {
    expect(returnBodySchema.safeParse({ transferId: ID, reason: "Expired cans", lines: [{ transferLineId: ID, quantity: 2 }] }).success).toBe(true);
    expect(returnBodySchema.safeParse({ transferId: ID, reason: "", lines: [{ transferLineId: ID, quantity: 2 }] }).success).toBe(false);
    expect(returnBodySchema.safeParse({ transferId: ID, reason: "Expired", lines: [] }).success).toBe(false);
    expect(returnBodySchema.safeParse({ transferId: ID, reason: "Expired", lines: [{ transferLineId: ID, quantity: 0 }] }).success).toBe(false);
  });

  it("keeps a line's own reason, blank as none", () => {
    const body = returnBodySchema.parse({ transferId: ID, reason: "Wrong order", lines: [{ transferLineId: ID, quantity: 1, reason: "  " }] });
    expect(body.lines[0]?.reason).toBeNull();
  });
});

describe("LubBay B2B", () => {
  it("is approved by its own approvers", () => {
    expect(approvalTypes).toContain("LUBBAY_B2B");
  });

  it("asks a client for name, TIN and location", () => {
    expect(b2bClientBodySchema.safeParse({ name: "Kigali Motors", tinNumber: "101234567", location: "Kigali" }).success).toBe(true);
    expect(b2bClientBodySchema.safeParse({ name: "Kigali Motors", location: "Kigali" }).success).toBe(false);
  });

  it("prices every quotation line", () => {
    const line = { itemId: ID, itemUnitId: ID, quantity: 4 };
    expect(b2bQuotationBodySchema.safeParse({ clientId: ID, dateDone: "2026-12-10", lines: [{ ...line, unitPrice: 100800 }] }).success).toBe(true);
    expect(b2bQuotationBodySchema.safeParse({ clientId: ID, dateDone: "2026-12-10", lines: [line] }).success).toBe(false);
  });

  it("takes payments only: there is no credit, it is paid before anything goes", () => {
    expect(b2bPaymentBodySchema.safeParse({ modeId: ID, amount: "50000", paidOn: "2026-12-10" }).success).toBe(true);
    expect(b2bPaymentBodySchema.parse({ kind: "credit", modeId: ID, amount: 1, paidOn: "2026-12-10" })).not.toHaveProperty("kind");
  });

  it("asks why a quotation is rejected or cancelled, not why it is sent", () => {
    expect(b2bQuotationStatusSchema.safeParse({ status: "sent" }).success).toBe(true);
    expect(b2bQuotationStatusSchema.safeParse({ status: "rejected" }).success).toBe(false);
    expect(b2bQuotationStatusSchema.safeParse({ status: "cancelled", comment: "Client went elsewhere" }).success).toBe(true);
  });
});
