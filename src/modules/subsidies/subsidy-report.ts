import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { ClassicReport, FOOT, breathe, MARGIN, MAROON, figure, kigali, reportCompany, slashed, type ReportCompany, type TextStyle } from "../../shared/pdf/classic-report.js";
import { BusinessError } from "../../utils/errors.js";
import { classifySales, type TrackingFilter } from "./subsidy-tracking.js";

/** `19xxxxxxxxxx3759`: a card's code, never in full on a paper that leaves the company. */
export const maskCard = (code: string | null | undefined) =>
  (!code ? "" : code.length <= 6 ? code : `${code.slice(0, 2)}${"x".repeat(code.length - 6)}${code.slice(-4)}`);

/** Every sale the filters match that carries a subsidy, oldest first — the report RURA and RRA read. */
export async function subsidyReport(db: PrismaClient, filter: TrackingFilter) {
  const rows = (await classifySales(db, filter)).filter((r) => r.state === "applied");
  const cards = { select: { cardCode: true } } as const;
  const details = new Map<string, Awaited<ReturnType<typeof read>>[number]>();
  const read = (ids: string[]) => db.generalTransaction.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, platNumber: true, unitPrice: true, ebmSlipNo: true, item: { select: { name: true } }, site: { select: { name: true } },
      client: { select: { name: true, clientCode: true } }, user: { select: { firstName: true, lastName: true } },
      cardCopy: { select: { card: cards, copyCard: cards } },
    },
  });
  for (let i = 0; i < rows.length; i += 5000) for (const d of await read(rows.slice(i, i + 5000).map((r) => r.id))) details.set(d.id, d);
  const lines = rows.map((r) => {
    const d = details.get(r.id)!;
    return {
      at: r.confirmedAt ?? r.createdAt, site: d.site.name, client: d.client?.name ?? d.client?.clientCode ?? "", plate: d.platNumber ?? r.car?.plateNo ?? "",
      card: maskCard(d.cardCopy?.card.cardCode), product: `${d.item.name} - 1x`,
      quantity: Number(r.quantity), price: Number(d.unitPrice), amount: Number(r.amount), rate: Number(r.subsidyRate), subsidy: Number(r.subsidyAmount),
      net: Number(r.amount) - Number(r.subsidyAmount), servedBy: d.user ? `${d.user.lastName} ${d.user.firstName}`.trim() : "", ebm: d.ebmSlipNo ?? "",
    };
  }).sort((a, b) => a.at.getTime() - b.at.getTime());
  const sum = (k: "quantity" | "amount" | "subsidy" | "net") => lines.reduce((t, l) => t + Math.round(l[k] * 100), 0) / 100;
  const day = (d: Date | undefined) => slashed(kigali(d ?? new Date()));
  return {
    from: day(filter.startDate ?? lines[0]?.at), to: day(filter.endDate ?? lines.at(-1)?.at), lines,
    totals: { quantity: sum("quantity"), amount: sum("amount"), subsidy: sum("subsidy"), net: sum("net") },
  };
}
type Report = Awaited<ReturnType<typeof subsidyReport>>;
/** `07/12/2026 05:44` */
const closed = (at: Date) => `${slashed(kigali(at))} ${kigali(at).slice(11, 16)}`;

const COLUMNS: Array<[string, number, TextStyle["align"]]> = [["#", 19.84, "center"], ["PSS-Name", 62.36, "left"], ["Client-name", 62.36, "left"], ["Closed at", 62.36, "center"],
  ["Vehicle ID", 39.69, "center"], ["Card Number", 70.87, "center"], ["Product", 38.09, "left"], ["Qty (L)", 42.47, "right"], ["P.U", 36.85, "right"], ["Amount", 56.1, "right"],
  ["Sub. Rate", 28.35, "right"], ["Subsidy Amt", 53.86, "right"], ["Net Payable", 56.1, "right"], ["Served-by", 56.69, "left"], ["EBM Slip No", 73.7, "center"]];
const ROW = 17.008, TALL = 19.843;

/** Past this a PDF is hundreds of pages nobody reads: the CSV has no limit. */
const PDF_ROWS = 20_000;

export async function renderSubsidyReport(report: Report, company: ReportCompany) {
  if (report.lines.length > PDF_ROWS) throw new BusinessError("REPORT_TOO_BIG", `${report.lines.length.toLocaleString("en-US")} sales are too many for a PDF: choose fewer days or a site, or take the CSV`);
  const pdf = new ClassicReport("Subsidy Transactions Report", "landscape");
  const right = 813.54, text = right - 2.835;
  let y = 0;
  const top = () => {
    pdf.logo(22.68, MARGIN, 79.37, 77.76);
    pdf.text(/\bltd\b/i.test(company.name) ? company.name : `${company.name} LTD`, text, 41.35, { font: "bold", size: 15, color: MAROON, align: "right" });
    [company.taxId && `TIN: ${company.taxId}`, company.address, company.phone && `Phone: ${company.phone}`, [company.email && `Email: ${company.email}`, company.website].filter(Boolean).join("  |  ")]
      .filter(Boolean).forEach((line, i) => pdf.text(line, text, 53.42 + i * 11.34, { size: 8, color: "#505050", align: "right" }));
    pdf.line(MARGIN, right, 107.72, MAROON, 1.42);
    const mid = pdf.width / 2;
    pdf.text("Subsidy Transactions Report", mid, 131.76, { font: "bold", size: 14, color: MAROON, align: "center" });
    pdf.text(`Currency: ${company.currency}`, mid, 148.68, { font: "italic", size: 9, color: MAROON, align: "center" });
    pdf.text(`Period: ${report.from} - ${report.to}`, mid, 164.57, { size: 10, align: "center" });
    let x = MARGIN;
    for (const [name, w] of COLUMNS) { pdf.cell(x, 175.75, w, TALL, name, { font: "bold", size: 7, color: "#ffffff", fill: MAROON, border: MAROON, align: "center" }); x += w; }
    y = 195.59;
  };
  const room = (h: number) => { if (y + h > pdf.height - FOOT + 17.5) { pdf.page(); top(); } };
  top();
  for (const [i, l] of report.lines.entries()) {
    if (i % 50 === 49) await breathe();
    if (y + ROW > pdf.height - FOOT + 0.01) { pdf.page(); top(); }
    const cells = [String(i + 1), l.site, l.client, closed(l.at), l.plate, l.card, l.product, figure(l.quantity), figure(l.price, 0), figure(l.amount, 0), figure(l.rate, 0),
      figure(l.subsidy, 0), figure(l.net, 0), l.servedBy, l.ebm];
    let x = MARGIN;
    cells.forEach((value, c) => {
      const [, w, align] = COLUMNS[c]!;
      let size = c === 14 ? 6 : 7;
      while (c === 14 && size > 4.5 && pdf.measure(value, { size }) > w - 4) size -= 0.25;
      pdf.cell(x, y, w, ROW, align === "left" ? pdf.cut(value, w - 5.67, { size }) : value, { size, align, border: "#000000", fill: i % 2 ? "#f5f5f5" : undefined });
      x += w;
    });
    y += ROW;
  }
  room(TALL);
  const t = report.totals;
  const totals = ["", "", "", "", "", "", "", figure(t.quantity), "", figure(t.amount, 0), "", figure(t.subsidy, 0), figure(t.net, 0), "", ""];
  const style = { font: "bold" as const, size: 8, align: "right" as const, fill: "#dcdcdc", border: "#000000" };
  pdf.cell(MARGIN, y, 355.57, TALL, "TOTAL", style);
  let x = MARGIN + 355.57;
  for (let c = 7; c < COLUMNS.length; c++) { pdf.cell(x, y, COLUMNS[c]![1], TALL, totals[c]!, style); x += COLUMNS[c]![1]; }
  const { start, count } = pdf.doc.bufferedPageRange();
  for (let i = start; i < start + count; i++) {
    pdf.doc.switchToPage(i);
    const at = (MARGIN + right) / 2 - pdf.measure(`Page ${i + 1}/{nb}`, { font: "italic", size: 8 }) / 2;
    pdf.text(`Page ${i + 1}/${count}`, at, 575, { font: "italic", size: 8 });
  }
  return pdf.finish();
}
export const subsidyPdf = async (db: PrismaClient, filter: TrackingFilter) => renderSubsidyReport(await subsidyReport(db, filter), await reportCompany(db));

/** A field as the old export wrote it: quoted when it holds a space, a comma or a quote. */
const field = (v: string) => (/[\s,"]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
export function subsidyCsv({ lines, totals: t }: Report) {
  const rows = [["#", "Site-name", "Client-name", "Closed at", "Vehicle ID", "Card Number", "Product", "Quantity", "P.U", "Amount", "subsidy rate", "subsidy Amount", "Net To be Payed", "Served-by", "EBM Slip No"],
    ...lines.map((l, i) => [String(i + 1), l.site, l.client, closed(l.at), l.plate, l.card, l.product, figure(l.quantity), figure(l.price), figure(l.amount, 0), figure(l.rate), figure(l.subsidy), figure(l.net, 1), l.servedBy, l.ebm]),
    ["TOTAL", "", "", "", "", "", "", figure(t.quantity), "", figure(t.amount, 0), "", figure(t.subsidy), figure(t.net, 1), "", ""]];
  return `﻿${rows.map((r) => r.map(field).join(",")).join("\n")}\n`;
}
