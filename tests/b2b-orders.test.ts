import { describe, expect, it } from "vitest";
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
  const reExport = { quotationId: ID, type: "reExport", truckPlate: "rab123f", trailerPlate: "tr-884", destinationCountry: "DRC", customsDocumentNo: "EX-1" };

  it("makes a re-export name its truck, trailer, destination and customs document", () => {
    const issues = createB2BOrderSchema.safeParse({ quotationId: ID, type: "reExport" }).error?.issues ?? [];
    expect(issues.map((issue) => issue.path[0]).sort()).toEqual(["customsDocumentNo", "destinationCountry", "trailerPlate", "truckPlate"]);
    expect(createB2BOrderSchema.parse(reExport)).toMatchObject({ truckPlate: "RAB123F", trailerPlate: "TR-884" });
  });

  it("refuses a truck on a transfer, which changes owner in the depot", () => {
    expect(createB2BOrderSchema.safeParse({ quotationId: ID, type: "transfer" }).success).toBe(true);
    expect(createB2BOrderSchema.safeParse({ quotationId: ID, type: "transfer", truckPlate: "RAB123F" }).success).toBe(false);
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
