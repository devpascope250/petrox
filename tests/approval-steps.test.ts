import { describe, expect, it, vi } from "vitest";
import {
  APPROVAL_LABEL, CONFIGURABLE, approvalKinds, loadApprovalSteps, saveApprovalSteps, stepCount, stepName, stepsOf,
} from "../src/modules/approvals/approvals.js";

/** A stand-in database holding ApprovalStep rows. */
function fakeDb(rows: Array<{ type: string; step: number; name: string }> = []) {
  const db = {
    rows,
    approvalStep: {
      findMany: vi.fn(async () => [...db.rows].sort((a, b) => a.type.localeCompare(b.type) || a.step - b.step)),
      deleteMany: vi.fn(async ({ where }: { where: { type: string } }) => { db.rows = db.rows.filter((r) => r.type !== where.type); }),
      createMany: vi.fn(async ({ data }: { data: typeof rows }) => { db.rows.push(...data); }),
      create: vi.fn(async ({ data }: { data: (typeof rows)[number] }) => { db.rows.push(data); }),
    },
    moduleApprover: { updateMany: vi.fn(async () => ({ count: 0 })) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return db;
}

describe("approval steps set on the Approvals page", () => {
  it("cash reports, loading orders, B2B orders and B2B credit are kinds", () => {
    expect(APPROVAL_LABEL.CASH_REPORT).toBe("Cash reports");
    expect(stepsOf("CASH_REPORT")).toEqual(["Approve"]);
    expect(stepsOf("B2B_CREDIT")).toEqual(["Approve"]);
    expect(Object.keys(CONFIGURABLE).sort()).toEqual(["B2B_RE_EXPORT", "B2B_TRANSFER", "LOADING_ORDER"]);
  });

  it("defaults: a loading order needs one step, a B2B order none", async () => {
    await loadApprovalSteps(fakeDb() as never);
    expect(stepCount("LOADING_ORDER")).toBe(1);
    expect(stepCount("B2B_TRANSFER")).toBe(0);
  });

  it("saved steps are used at once, by name, and steps removed switch their people off", async () => {
    const db = fakeDb();
    await saveApprovalSteps(db as never, "LOADING_ORDER", ["Check", "Finance", "Director"], "u1");
    expect(stepCount("LOADING_ORDER")).toBe(3);
    expect(stepName("LOADING_ORDER", 2)).toBe("Finance");
    expect(approvalKinds().find((k) => k.type === "LOADING_ORDER")?.steps.map((s) => s.name)).toEqual(["Check", "Finance", "Director"]);
    expect(db.moduleApprover.updateMany).toHaveBeenLastCalledWith({ where: { type: "LOADING_ORDER", step: { gt: 3 }, status: "active" }, data: { status: "inactive" } });

    await saveApprovalSteps(db as never, "B2B_TRANSFER", ["Finance"], "u1");
    expect(stepCount("B2B_TRANSFER")).toBe(1);
    // Back to none: no signature needed, not the default.
    await saveApprovalSteps(db as never, "B2B_TRANSFER", [], "u1");
    expect(stepCount("B2B_TRANSFER")).toBe(0);
    await loadApprovalSteps(db as never);
    expect(stepCount("B2B_TRANSFER")).toBe(0);
    expect(stepCount("LOADING_ORDER")).toBe(3);
  });

  it("refuses fixed kinds, a loading order with no step, and too many steps", async () => {
    const db = fakeDb();
    await expect(saveApprovalSteps(db as never, "CASH_REPORT", ["A", "B"], "u1")).rejects.toThrow(/fixed steps/);
    await expect(saveApprovalSteps(db as never, "LOADING_ORDER", [], "u1")).rejects.toThrow(/at least 1/);
    await expect(saveApprovalSteps(db as never, "LOADING_ORDER", ["a", "b", "c", "d", "e", "f", "g"], "u1")).rejects.toThrow(/At most/);
    await loadApprovalSteps(fakeDb() as never);
  });
});
