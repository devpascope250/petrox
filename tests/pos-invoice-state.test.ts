import { describe, expect, it } from "vitest";
import { posTransactionListQuerySchema } from "../src/modules/pos-transactions/pos-transaction.schema.js";
import { notInvoicedWhere } from "../src/modules/pos-transactions/pos-transaction.repository.js";

describe("POS transactions: invoiced or not", () => {
  it("filters by invoiced, as on and off", () => {
    expect(posTransactionListQuerySchema.parse({ invoiced: "true" }).invoiced).toBe(true);
    expect(posTransactionListQuerySchema.parse({ invoiced: "false" }).invoiced).toBe(false);
    expect(posTransactionListQuerySchema.parse({}).invoiced).toBeUndefined();
  });
  it("calls a sale not invoiced only when it is billed later and on no invoice", () => {
    expect(notInvoicedWhere).toMatchObject({ status: "confirmed", clientId: { not: null }, invoiceId: null });
  });
});
