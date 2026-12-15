import { describe, expect, it } from "vitest";
import {
  approvalTypes, returnBodySchema,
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

describe("selling to clients", () => {
  it("is a site sale: central has no B2B approvers", () => {
    expect(approvalTypes).not.toContain("LUBBAY_B2B");
  });
});
