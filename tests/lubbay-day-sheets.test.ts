import { describe, expect, it } from "vitest";
import { fixed, frw, packOf, whole } from "../src/modules/lubbay/sheets/sheet-pdf.js";
import { accountLabel, familyOf, groupOf, packLabel } from "../src/modules/lubbay/sheets/sheet-data.js";
import { fuelOf, modeRank, renderPisteSheet, salesDayOf, type PisteSheetData } from "../src/modules/lubbay/sheets/piste-sheet.js";
import { renderBaySheet, sheetDay, type BaySheetData } from "../src/modules/lubbay/sheets/bay-sheet.js";

const shift = (from: string, to: string) => ({ startAt: new Date(`1970-01-01T${from}:00Z`), endAt: new Date(`1970-01-01T${to}:00Z`) });
const day = (d: Date) => d.toISOString().slice(0, 10);
/** A Kigali wall-clock time. */
const kigali = (t: string) => new Date(`${t}:00+02:00`);

describe("the day a sale belongs to on the Feuille de Tour", () => {
  const night = shift("19:00", "07:00"), long = shift("07:00", "01:30"), noon = shift("13:00", "19:00");
  it("keeps the night shift's sales after midnight on the evening it started", () => {
    expect(day(salesDayOf(kigali("2026-12-01T23:50"), night))).toBe("2026-12-01");
    expect(day(salesDayOf(kigali("2026-12-02T00:21"), night))).toBe("2026-12-01");
    expect(day(salesDayOf(kigali("2026-12-02T06:35"), night))).toBe("2026-12-01");
  });
  it("allows a late handover", () => expect(day(salesDayOf(kigali("2026-12-02T07:29"), night))).toBe("2026-12-01"));
  it("starts the new day with the morning shift, even opened a little early", () => {
    expect(day(salesDayOf(kigali("2026-12-02T00:40"), long))).toBe("2026-12-01");
    expect(day(salesDayOf(kigali("2026-12-02T06:50"), long))).toBe("2026-12-02");
  });
  it("leaves a shift inside one day, and a sale with no shift, on its own day", () => {
    expect(day(salesDayOf(kigali("2026-12-01T14:00"), noon))).toBe("2026-12-01");
    expect(day(salesDayOf(kigali("2026-12-02T00:10"), null))).toBe("2026-12-02");
  });
});

describe("how the old sheets wrote things", () => {
  it("packs", () => {
    expect(packOf("12X1L")).toEqual({ count: "12", bottle: "1L" });
    expect(packOf("24X250ML")).toEqual({ count: "24", bottle: "250ML" });
    expect(packOf("LT")).toEqual({ count: "1", bottle: "L" });
    expect(packOf("PC")).toEqual({ count: "1", bottle: "" });
    expect(packLabel("RUBIA XT 15W40", "5L")).toBe("RUBIA XT 15W40 5L");
    expect(packLabel("CYLINDER total 12KG", "KG")).toBe("CYLINDER total 12KG");
    expect(packLabel("SUPER OIL", "L")).toBe("SUPER OIL L");
  });
  it("figures", () => {
    expect(fixed(-0.001)).toBe("0.00");
    expect(fixed(-22610)).toBe("-22,610.00");
    expect(whole(29400)).toBe("29,400");
    expect(whole(10.5)).toBe("10.50");
    expect(frw(6750)).toBe("6,750.00 FRW");
  });
  it("the date", () => {
    expect(sheetDay(new Date("2026-12-01T00:00:00Z"))).toBe("2026 December 1st");
    expect(sheetDay(new Date("2026-12-12T00:00:00Z"))).toBe("2026 December 12th");
    expect(sheetDay(new Date("2026-12-23T00:00:00Z"))).toBe("2026 December 23rd");
  });
  it("payment modes, in the old sheet's names and order", () => {
    const named = [["VISA BK", "card"], ["BK PAY", "transfer"], ["Bank Transfer", "transfer"], ["CHECK", "bank"], ["VISA Equity", "card"], ["MOBILE MONEY", "mobileMoney"]].map(([name, type]) => accountLabel({ name: name!, type: type! }));
    expect(named.sort((a, b) => modeRank(a) - modeRank(b))).toEqual(["MoMo", "CHECK", "Bank Transfer", "VISA Equity", "VISA BK", "BK PAY"]);
  });
  it("product families and groups", () => {
    expect([familyOf("LUBLICANT"), familyOf("GAS"), familyOf("SPARE PARTS"), familyOf("FUEL")]).toEqual(["lubes", "gas", "spares", "fuel"]);
    expect(groupOf(["LUBLICANT", "LIQUIDES DE FREIN", "HBF 4"])).toBe("LIQUIDES DE FREIN");
    expect(groupOf(["SPARE PARTS", "51070"])).toBe("SPARE PARTS");
    expect(fuelOf({ name: "AGO", itemClass: { name: "Diesel" } })).toBe("DIESEL");
    expect(fuelOf({ name: "PMS", itemClass: { name: "Petrol" } })).toBe("ESSENCE");
  });
});

describe("the PDFs", () => {
  const cash = { waiting: 0, approved: 0, reporter: null, approver: null, settled: false };
  const pages = (pdf: Buffer) => (pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length;
  const bay = (credits: number): BaySheetData => ({
    site: { id: "s", name: "BAY" }, date: new Date("2026-12-01T00:00:00Z"), sold: [["LUBRIFIANTS", 0]], served: [], total: 0, electronic: [], totalElectronic: 0,
    litres: { before: 0, day: 0 }, credits: Array.from({ length: credits }, (_, i) => [`Client ${i}`, 100]), discounts: [], spent: [],
    totals: { credit: 0, discount: 0, expense: 0 }, deduction: 0, toBank: 0, gap: 0, cash, catalogue: [], stock: [],
  });
  it("prints a bay's day with nothing sold, and one with long lists", async () => {
    expect(pages(await renderBaySheet(bay(0)))).toBe(3);
    expect(pages(await renderBaySheet(bay(120)))).toBeGreaterThan(4);
  });
  const fuel = (name: "ESSENCE" | "DIESEL" | "KEROSENE") => ({ fuel: name, before: 0, day: 0, amount: 0, price: 0 });
  const piste = (clients: number, expenses: number): PisteSheetData => ({
    site: { id: "s", name: "PISTE" }, date: new Date("2026-12-01T00:00:00Z"), fuels: [fuel("ESSENCE"), fuel("DIESEL"), fuel("KEROSENE")], tanks: [], nozzles: [],
    total: 0, lubes: 0, gas: 0, paid: [], totalElectronic: 0, momo: 0, momoFee: 0, totalSpent: 0, totalCredit: 0, deduction: 0, toBank: 0, gapToBank: 0,
    spent: Array.from({ length: expenses }, () => ({ name: "Fuel", note: "", amount: 1 })),
    credits: Array.from({ length: clients }, (_, i) => ({ name: `Client ${i}`, card: "No Card", amount: 1 })),
    cheques: [], remises: { litres: 0, amount: 0, rows: [] }, cash, attendants: [], catalogue: [], stock: [], validated: false,
  });
  it("prints a forecourt's day with nothing on it, and one with long lists on either side", async () => {
    expect(pages(await renderPisteSheet(piste(0, 0)))).toBe(4);
    expect(pages(await renderPisteSheet(piste(90, 0)))).toBeGreaterThan(4);
    expect(pages(await renderPisteSheet(piste(0, 90)))).toBeGreaterThan(4);
    expect(pages(await renderPisteSheet(piste(90, 90)))).toBeLessThan(10);
  });
});
