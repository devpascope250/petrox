import { describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../src/shared/auth/context-user.js";
import { addDays, businessToday, DashboardService } from "../src/modules/dashboard/dashboard.service.js";

const actor = (position: AuthUser["position"], siteId: string | null): AuthUser => ({
  userId: "user-id", position, roleId: "role-id", role: "Role", permissions: [], siteId, clientId: null,
});

function setup() {
  const repo = {
    dailySales: vi.fn().mockResolvedValue([]),
    baySaleCounts: vi.fn().mockResolvedValue([]),
    sites: vi.fn().mockResolvedValue([]),
    items: vi.fn().mockResolvedValue([]),
  };
  return { repo, service: new DashboardService(repo as never) };
}

describe("dashboard days", () => {
  it("counts the business day in Rwanda time", () => {
    expect(businessToday(new Date("2026-10-12T21:59:00Z"))).toBe("2026-10-12");
    expect(businessToday(new Date("2026-10-12T22:00:00Z"))).toBe("2026-10-13");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("runs from 1 January to yesterday, and compares the month with the same days of the last", async () => {
    const { repo, service } = setup();
    const result = await service.summary({}, actor("superAdmin", null), new Date("2026-10-13T13:25:00Z"));
    expect(result.period).toMatchObject({ startDate: "2026-01-01", endDate: "2026-10-12", excludesToday: true });
    expect(result.summary.month.previousPeriod).toMatchObject({ startDate: "2026-09-01", endDate: "2026-09-12" });
    expect(repo.dailySales).toHaveBeenCalledWith("2026-01-01", "2026-10-12", undefined);
  });

  it("stops the previous month at its last day", async () => {
    const { service } = setup();
    // Yesterday was 31 March, so the month before ends on 28 February.
    const result = await service.summary({}, actor("superAdmin", null), new Date("2026-04-01T10:00:00Z"));
    expect(result.summary.month.previousPeriod).toMatchObject({ startDate: "2026-02-01", endDate: "2026-02-28" });
  });

  it("reaches back into December when the year has only just started", async () => {
    const { repo, service } = setup();
    const result = await service.summary({}, actor("superAdmin", null), new Date("2027-01-05T10:00:00Z"));
    expect(result.period).toMatchObject({ startDate: "2027-01-01", endDate: "2027-01-04" });
    expect(repo.dailySales).toHaveBeenCalledWith("2026-12-01", "2027-01-04", undefined);
  });
});

describe("fuel and the bay", () => {
  it("shows each apart, adds the money, keeps litres to fuel and counts a bay sale once", async () => {
    const { repo, service } = setup();
    const day = "2026-10-12";
    repo.dailySales.mockResolvedValue([
      { source: "fuel", siteId: "s1", itemId: "diesel", day, quantity: 100, amount: 160000, count: 4 },
      { source: "bay", siteId: "s2", itemId: "oil", day, quantity: 8, amount: 40000, count: 2 },
      { source: "bay", siteId: "s2", itemId: "filter", day, quantity: 2, amount: 10000, count: 2 },
    ]);
    // Two bay sales, each holding oil and a filter.
    repo.baySaleCounts.mockResolvedValue([{ siteId: "s2", day, count: 2, bay: 2, service: 0 }]);
    repo.sites.mockResolvedValue([{ id: "s1", name: "Forecourt" }, { id: "s2", name: "Bay" }]);
    repo.items.mockResolvedValue([
      { id: "diesel", name: "Diesel", baseUnit: { code: "LT" } },
      { id: "oil", name: "Oil", baseUnit: { code: "LT" } },
      { id: "filter", name: "Filter", baseUnit: { code: "PC" } },
    ]);
    const result = await service.summary({}, actor("superAdmin", null), new Date("2026-10-13T10:00:00Z"));
    expect(result.summary).toMatchObject({ amount: 210000, quantity: 100, count: 6, averagePrice: 1600 });
    expect(result.summary.sources).toMatchObject([
      { source: "fuel", amount: 160000, count: 4, yesterday: { amount: 160000 } },
      { source: "bay", amount: 50000, count: 2, month: { amount: 50000 }, bestMonth: { month: "2026-10", amount: 50000 } },
      { source: "service", amount: 0, count: 0, bestMonth: null },
    ]);
    expect(result.sites.find((row) => row.site.id === "s2")).toMatchObject({ amount: 50000, quantity: 0, count: 2 });
    expect(result.items.find((row) => row.item.id === "oil")).toMatchObject({ source: "bay", quantity: 8 });
  });
});

describe("dashboard access", () => {
  it("holds site staff to their own site", async () => {
    const { repo, service } = setup();
    await service.summary({}, actor("siteManager", "own-site"), new Date("2026-10-13T10:00:00Z"));
    expect(repo.dailySales).toHaveBeenCalledWith(expect.any(String), expect.any(String), "own-site");
    expect(repo.sites).toHaveBeenCalledWith("own-site");
  });

  it("refuses client users", async () => {
    const { service } = setup();
    await expect(service.summary({}, actor("clientAdmin", null))).rejects.toMatchObject({ statusCode: 403 });
  });
});
