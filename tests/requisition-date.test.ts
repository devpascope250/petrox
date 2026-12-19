import { describe, expect, it } from "vitest";
import { createRequisitionSchema, editRequisitionSchema, kigaliToday } from "../src/modules/requisitions/requisition.schema.js";

const line = { itemId: "00000000-0000-4000-8000-000000000001", quantity: 1000 };

describe("requisition date", () => {
  it("is the Kigali day: 23:30 UTC is already tomorrow", () => {
    expect(kigaliToday(new Date("2026-12-18T23:30:00Z"))).toBe("2026-12-19");
    expect(kigaliToday(new Date("2026-12-18T21:30:00Z"))).toBe("2026-12-18");
  });

  it("may be left out, or any day up to today", () => {
    expect(createRequisitionSchema.parse({ lines: [line] }).requisitionDate).toBeUndefined();
    expect(createRequisitionSchema.parse({ requisitionDate: "2026-12-01", lines: [line] }).requisitionDate).toBe("2026-12-01");
    expect(createRequisitionSchema.safeParse({ requisitionDate: kigaliToday(), lines: [line] }).success).toBe(true);
  });

  it("is never a day still to come, nor a non-date", () => {
    expect(createRequisitionSchema.safeParse({ requisitionDate: "2999-01-01", lines: [line] }).success).toBe(false);
    expect(createRequisitionSchema.safeParse({ requisitionDate: "19/12/2026", lines: [line] }).success).toBe(false);
    expect(editRequisitionSchema.safeParse({ requisitionDate: "2999-01-01", lines: [{ id: line.itemId, quantity: 5 }] }).success).toBe(false);
  });
});
