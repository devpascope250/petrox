import { describe, expect, it, vi } from "vitest";
import { Prisma } from "../prisma/generated/prisma/client.js";
import { PumpTests, pumpTestBodySchema, pumpTestDecideSchema } from "../src/modules/pump-tests/pump-tests.js";
import { splitRejection } from "../scripts/legacy/steps/pump-tests.js";

const SITE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const READING = "33333333-3333-4333-8333-333333333333";
const manager = { userId: "u-1", siteId: SITE, position: "siteManager" } as never;
const elsewhere = { userId: "u-2", siteId: OTHER, position: "siteManager" } as never;

/** A reading of 120 L at 2,000 a litre, with `tested` litres already tested on it. */
function fakeDb({ start = 1000, end = 1120, tested = 0 } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const reading = {
    id: READING, siteId: SITE, pumpId: "p", nozzleId: "n", itemId: "i", shiftSiteId: "s", dateOn: new Date("2026-12-17T00:00:00Z"), attendantId: "a",
    startIndex: new Prisma.Decimal(start), endIndex: new Prisma.Decimal(end), sellingPrice: new Prisma.Decimal(2000), nozzle: { name: "Nozzle 9" },
    pumpTests: tested ? [{ litres: new Prisma.Decimal(tested) }] : [],
  };
  const db = {
    userSites: { findMany: vi.fn(async () => []) },
    pumpIndex: { findUnique: vi.fn(async () => reading) },
    pumpTest: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { created.push(data); return { id: "t-1", testNo: data.testNo, site: { name: "Site" } }; }),
      findUnique: vi.fn(async () => {
        const d = created[0]!;
        return {
          id: "t-1", testNo: d.testNo, dateOn: d.dateOn, litres: d.litres, unitPrice: d.unitPrice, amount: d.amount, documentUrl: null, note: null,
          status: "pending", createdAt: new Date(), decidedAt: null, decisionNote: null, pumpIndexId: READING,
          site: { id: SITE, name: "Site" }, pump: { id: "p", name: "P" }, nozzle: { id: "n", name: "Nozzle 9" }, item: { id: "i", name: "PMS" },
          shiftSite: { id: "s", shift: { name: "Shift 1" } }, attendant: null, creator: { id: "u-1", firstName: "A", lastName: "B" }, decider: null,
        };
      }),
    },
    user: { findMany: vi.fn(async () => [{ id: "boss" }]) },
    notice: { create: vi.fn(async () => ({ id: "n-1" })) },
    $queryRaw: vi.fn(async () => [{ value: 7n }]),
    $executeRaw: vi.fn(async () => 1),
  };
  (db as Record<string, unknown>).$transaction = async (fn: (tx: unknown) => unknown) => fn(db);
  return { db, created };
}

describe("pump test rules", () => {
  it("takes the litres from the amount at the reading's price, and copies the price", async () => {
    const { db, created } = fakeDb();
    const test = await new PumpTests(db as never).create(pumpTestBodySchema.parse({ pumpIndexId: READING, amount: 24000 }), manager);
    expect(Number(created[0]!.litres)).toBe(12);
    expect(Number(created[0]!.amount)).toBe(24000);
    expect(Number(created[0]!.unitPrice)).toBe(2000);
    expect(created[0]!.attendantId).toBe("a");
    expect(test.litres).toBe(12);
    expect(db.notice.create).toHaveBeenCalled();
  });

  it("is never more than the meter counted, tests already made included", async () => {
    const { db } = fakeDb({ tested: 100 });
    await expect(new PumpTests(db as never).create(pumpTestBodySchema.parse({ pumpIndexId: READING, litres: 25 }), manager))
      .rejects.toMatchObject({ code: "PUMP_TEST_TOO_MUCH" });
    const ok = fakeDb({ tested: 100 });
    await expect(new PumpTests(ok.db as never).create(pumpTestBodySchema.parse({ pumpIndexId: READING, litres: 20 }), manager)).resolves.toBeTruthy();
  });

  it("needs the shift's closing index first", async () => {
    const { db } = fakeDb({ end: 1000 });
    await expect(new PumpTests(db as never).create(pumpTestBodySchema.parse({ pumpIndexId: READING, litres: 5 }), manager))
      .rejects.toMatchObject({ code: "PUMP_TEST_OPEN_READING" });
  });

  it("is refused at another site's nozzle", async () => {
    const { db } = fakeDb();
    await expect(new PumpTests(db as never).create(pumpTestBodySchema.parse({ pumpIndexId: READING, litres: 5 }), elsewhere))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  it("asks for litres or an amount, and a reason to reject", () => {
    expect(pumpTestBodySchema.safeParse({ pumpIndexId: READING }).success).toBe(false);
    expect(pumpTestDecideSchema.safeParse({ decision: "rejected" }).success).toBe(false);
    expect(pumpTestDecideSchema.safeParse({ decision: "rejected", note: "No photo of the measure" }).success).toBe(true);
    expect(pumpTestDecideSchema.safeParse({ decision: "approved" }).success).toBe(true);
  });
});

describe("old pump test comments", () => {
  it("takes the rejection reason out of the comment", () => {
    expect(splitRejection("Meter check after repair [REJECTED: no proof]")).toEqual({ reason: "no proof", comment: "Meter check after repair" });
    expect(splitRejection(" [REJECTED: double]")).toEqual({ reason: "double", comment: null });
    expect(splitRejection("Calibration")).toEqual({ reason: null, comment: "Calibration" });
    expect(splitRejection(null)).toEqual({ reason: null, comment: null });
  });
});
