import { describe, expect, it } from "vitest";
import { backdatedAt, backdateSchema, kigaliDay, stamped } from "../src/shared/dates/backdate.js";

describe("backdating a supply-chain record", () => {
  const now = new Date("2026-12-19T13:45:30.250Z"); // 15:45:30.250 in Kigali

  it("stamps nothing when no day, or today, was chosen", () => {
    expect(backdatedAt(undefined, now)).toBeUndefined();
    expect(backdatedAt("2026-12-19", now)).toBeUndefined();
    expect(stamped(undefined)).toEqual({});
  });

  it("puts a past day at the current Kigali time of day", () => {
    const at = backdatedAt("2026-06-12", now)!;
    expect(at.toISOString()).toBe("2026-06-12T13:45:30.250Z");
    expect(kigaliDay(at)).toBe("2026-06-12");
    expect(stamped(at)).toEqual({ createdAt: at });
  });

  it("keeps the Kigali day just after midnight", () => {
    const late = new Date("2026-12-18T22:10:00.000Z"); // 00:10 on the 19th in Kigali
    const at = backdatedAt("2026-06-12", late)!;
    expect(kigaliDay(at)).toBe("2026-06-12");
  });

  it("refuses a day still to come and anything that is not a date", () => {
    expect(backdateSchema.safeParse("2999-01-01").success).toBe(false);
    expect(backdateSchema.safeParse("12/06/2026").success).toBe(false);
    expect(backdateSchema.safeParse(undefined).success).toBe(true);
    expect(backdateSchema.safeParse("2026-06-12").success).toBe(true);
  });
});
