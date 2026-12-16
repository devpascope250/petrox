import { describe, expect, it } from "vitest";
import { alertLevel } from "../src/modules/stock-alerts/stock-alerts.js";
import { providersOf } from "../scripts/legacy/steps/service-washers.js";
import { rowSchema } from "../src/modules/out-of-system/out-of-system.js";

describe("stock alert levels", () => {
  it("is quiet with no minimum or enough stock", () => {
    expect(alertLevel(5, 0)).toBeNull();
    expect(alertLevel(10, 10)).toBeNull();
  });
  it("warns below the minimum and is critical at half or less", () => {
    expect(alertLevel(9, 10)).toBe("warning");
    expect(alertLevel(5, 10)).toBe("critical");
    expect(alertLevel(-1, 10)).toBe("critical");
  });
});

describe("old service providers", () => {
  it("reads a JSON list, a bare id, and nothing", () => {
    expect(providersOf('["2538","2645"]')).toEqual(["2538", "2645"]);
    expect(providersOf("283")).toEqual(["283"]);
    expect(providersOf("0")).toEqual([]);
    expect(providersOf(null)).toEqual([]);
    expect(providersOf('["12","12"]')).toEqual(["12"]);
  });
});

describe("out-of-system CSV row", () => {
  it("needs a reason and a quantity or an amount", () => {
    expect(rowSchema.safeParse({ plate: "RAA001A", quantity: 10, reason: "card short" }).success).toBe(true);
    expect(rowSchema.safeParse({ plate: "BIDON", amount: 12000, reason: "jerrycan" }).success).toBe(true);
    expect(rowSchema.safeParse({ plate: "RAA001A", quantity: 10, reason: " " }).success).toBe(false);
    expect(rowSchema.safeParse({ plate: "RAA001A", reason: "card short" }).success).toBe(false);
  });
});
