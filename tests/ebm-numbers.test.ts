import { describe, expect, it, vi } from "vitest";
import { assertEbmFree, ebmBodySchema, ebmSlipSchema, tidyEbm } from "../src/shared/ebm/ebm-slip.js";
import { confirmTransactionSchema, ebmNumberSchema } from "../src/modules/mobile/transactions/transactions.schema.js";
import { maskCard, subsidyCsv } from "../src/modules/subsidies/subsidy-report.js";
import { paperStatus } from "../src/modules/client-invoices/invoice-pdf.js";

describe("EBM numbers", () => {
  it("are kept one way, however they are typed", () => {
    expect(tidyEbm("  sdc010193766 / 16113. ")).toBe("SDC010193766/16113");
    expect(tidyEbm("Combined. SDC010194680/975")).toBe("Combined SDC010194680/975");
    expect(tidyEbm("combined")).toBe("");
  });
  it("refuse what is not a number, and empty takes one off", () => {
    expect(ebmSlipSchema.safeParse("no receipt!").success).toBe(false);
    expect(ebmBodySchema.parse({ ebmSlipNo: " " })).toEqual({ ebmSlipNo: null });
    expect(ebmBodySchema.safeParse({}).success).toBe(false);
    expect(ebmNumberSchema.safeParse({ ebmSlipNo: "" }).success).toBe(false);
  });
  it("may come with a POS confirm, or not", () => {
    const sale = { phone: "0788000000", pin: "12345", quantity: "10", unitPrice: "2927", amount: "29270" };
    expect(confirmTransactionSchema.parse(sale).ebmSlipNo).toBeUndefined();
    expect(confirmTransactionSchema.parse({ ...sale, ebmSlipNo: "sdc010193766/16113" }).ebmSlipNo).toBe("SDC010193766/16113");
  });
  it("belong to one sale, unless the second says the receipt is combined", async () => {
    const none = { findFirst: vi.fn().mockResolvedValue(null) };
    const db = { generalTransaction: { findFirst: vi.fn().mockResolvedValue({ transactionCode: "PSST1" }) }, fuelSale: none, lubBaySale: none } as never;
    await expect(assertEbmFree(db, "SDC010193766/16113")).rejects.toMatchObject({ code: "EBM_NUMBER_USED" });
    await expect(assertEbmFree(db, "Combined SDC010193766/16113")).resolves.toBeUndefined();
    await expect(assertEbmFree(db, null)).resolves.toBeUndefined();
  });
});

describe("the old papers", () => {
  it("never show a card in full", () => {
    expect(maskCard("1912050906300000")).toBe("19xxxxxxxxxx0000");
    expect(maskCard(null)).toBe("");
  });
  it("write the subsidy CSV as the old export did", () => {
    const line = { at: new Date("2026-12-07T03:44:03Z"), site: "FREEZONE-FORECOURT", client: "Example Transport Ltd", plate: "RAX000X", card: "19xxxxxxxxxx0000", product: "AGO - 1x",
      quantity: 63.17, price: 2927, amount: 184899, rate: 438, subsidy: 27668.52, net: 157230.48, servedBy: "Test ATTENDANT", ebm: "SDC010193766/16113" };
    const csv = subsidyCsv({ from: "", to: "", lines: [line], totals: { quantity: 63.17, amount: 184899, subsidy: 27668.52, net: 157230.48 } });
    expect(csv.split("\n")[1]).toBe('1,FREEZONE-FORECOURT,"Example Transport Ltd","07/12/2026 05:44",RAX000X,19xxxxxxxxxx0000,"AGO - 1x",63.17,"2,927.00","184,899",438.00,"27,668.52","157,230.5","Test ATTENDANT",SDC010193766/16113');
  });
  it("an unapproved payment request says so", () => {
    expect(paperStatus({ status: "pending", state: "pending", paidAmount: 0, balance: 10 }, "RWF")).toMatch(/not yet approved/);
    expect(paperStatus({ status: "approved", state: "overdue", paidAmount: 0, balance: 10 }, "RWF")).toBe("Unpaid");
    expect(paperStatus({ status: "approved", state: "open", paidAmount: 5, balance: 10 }, "RWF")).toBe("Partly paid, RWF 10.00 left");
  });
});
