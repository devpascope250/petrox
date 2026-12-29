import { describe, expect, it } from "vitest";
import { isBatchFinished } from "../src/modules/stock/stock.repository.js";
import { stockReportQuerySchema } from "../src/modules/stock/stock.schema.js";

describe("stock progress filter", () => {
  it("a received batch is finished only once nothing is left", () => {
    expect(isBatchFinished("received", 1200)).toBe(false);
    expect(isBatchFinished("received", 0)).toBe(true);
  });

  it("closed and withdrawn batches are finished; awaiting never is", () => {
    expect(isBatchFinished("closed", 35)).toBe(true);
    expect(isBatchFinished("cancelled", 5000)).toBe(true);
    expect(isBatchFinished("returned", 5000)).toBe(true);
    expect(isBatchFinished("awaiting", 0)).toBe(false);
  });

  it("accepts unfinished, finished and all, and nothing else", () => {
    for (const progress of ["unfinished", "finished", "all"]) {
      expect(stockReportQuerySchema.safeParse({ progress }).success).toBe(true);
    }
    expect(stockReportQuerySchema.safeParse({ progress: "done" }).success).toBe(false);
    expect(stockReportQuerySchema.safeParse({}).success).toBe(true);
  });
});
