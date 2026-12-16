import { describe, expect, it } from "vitest";
import { Prisma } from "../prisma/generated/prisma/client.js";
import { advancesOf, drawsFor } from "../src/modules/client-invoices/client-advances.js";
import { useAdvanceSchema, paymentBodySchema } from "../src/modules/client-invoices/client-invoices.js";

type Tx = { id: string; direction: "IN" | "OUT"; amount: number; referenceId: string | null; advanceOfId?: string | null; type?: string };

function fakeDb(rows: Tx[], payments: Array<{ walletTransactionId: string; reference: string | null; paymentNo: string; invoiceNo?: string }> = []) {
  return {
    walletTransaction: {
      findMany: async () => rows.map((r, i) => ({ type: "DEPOSIT", advanceOfId: null, ...r, amount: new Prisma.Decimal(r.amount), createdAt: new Date(Date.UTC(2026, 0, 1 + i)) })),
    },
    clientInvoicePayment: {
      findMany: async () => payments.map((p) => ({ ...p, allocations: p.invoiceNo ? [{ invoice: { invoiceNo: p.invoiceNo } }] : [] })),
    },
    walletDeposit: { findMany: async () => [] },
  } as never;
}

const left = (a: Array<{ reference: string; remaining: Prisma.Decimal }>) => a.map((x) => [x.reference, Number(x.remaining)]);

describe("Client advance: the wallet by payment reference", () => {
  it("names old advances by their payment reference and source invoice", async () => {
    const a = await advancesOf(fakeDb([{ id: "a", direction: "IN", amount: 100, referenceId: "CHQ 001 / INV-1" }]), "w");
    expect(a[0]).toMatchObject({ reference: "CHQ 001", sourceInvoiceNo: "INV-1" });
  });

  it("draws money-out from the oldest first", async () => {
    const a = await advancesOf(fakeDb([
      { id: "a", direction: "IN", amount: 100, referenceId: "A" },
      { id: "b", direction: "IN", amount: 50, referenceId: "B" },
      { id: "o", direction: "OUT", amount: 120, referenceId: "IPAY-1" },
    ]), "w");
    expect(left(a)).toEqual([["A", 0], ["B", 30]]);
    expect(Number(a[1].used)).toBe(20);
  });

  it("draws from the one named first, then the oldest", async () => {
    const a = await advancesOf(fakeDb([
      { id: "a", direction: "IN", amount: 100, referenceId: "A" },
      { id: "b", direction: "IN", amount: 50, referenceId: "B" },
      { id: "o", direction: "OUT", amount: 60, referenceId: "IPAY-1", advanceOfId: "b" },
    ]), "w");
    expect(left(a)).toEqual([["A", 90], ["B", 0]]);
  });

  it("names an overpayment by the payment's reference and the invoice it paid", async () => {
    const a = await advancesOf(fakeDb([{ id: "a", direction: "IN", amount: 7, referenceId: "IPAY-9" }], [{ walletTransactionId: "a", reference: "SLIP-77", paymentNo: "IPAY-9", invoiceNo: "INV-5" }]), "w");
    expect(a[0]).toMatchObject({ reference: "SLIP-77", sourceInvoiceNo: "INV-5" });
  });

  it("plans a draw oldest first, or from one reference only, and refuses more than there is", async () => {
    const a = await advancesOf(fakeDb([
      { id: "a", direction: "IN", amount: 100, referenceId: "A" },
      { id: "b", direction: "IN", amount: 50, referenceId: "B" },
    ]), "w");
    expect(drawsFor(a, new Prisma.Decimal(130))!.map((d) => [d.advance.reference, Number(d.amount)])).toEqual([["A", 100], ["B", 30]]);
    expect(drawsFor(a, new Prisma.Decimal(40), "b")!.map((d) => [d.advance.reference, Number(d.amount)])).toEqual([["B", 40]]);
    expect(drawsFor(a, new Prisma.Decimal(60), "b")).toBeNull();
    expect(drawsFor(a, new Prisma.Decimal(151))).toBeNull();
  });
});

describe("Invoice Payment inputs", () => {
  it("keeps an overpayment as advance unless told to distribute it", () => {
    const base = { clientId: "8b1c3c1e-0d6f-4b55-9a33-111111111111", source: "account", accountId: "abc", amount: 5, paidOn: "2026-12-01", reference: "R" };
    expect(paymentBodySchema.parse(base).overpay).toBe("advance");
    expect(paymentBodySchema.parse({ ...base, overpay: "distribute" }).overpay).toBe("distribute");
  });
  it("uses the advance oldest first unless a reference is chosen", () => {
    const v = useAdvanceSchema.parse({ clientId: "8b1c3c1e-0d6f-4b55-9a33-111111111111", invoiceId: "8b1c3c1e-0d6f-4b55-9a33-222222222222", amount: "10", advanceId: "" });
    expect(v.advanceId).toBeNull();
    expect(v.amount).toBe(10);
  });
});
