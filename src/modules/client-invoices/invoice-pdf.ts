import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { ClassicReport, FOOT, breathe, MARGIN, MAROON, RED, figure, kigali, reportCompany, type ReportCompany, type TextStyle } from "../../shared/pdf/classic-report.js";
import type { ClientInvoices } from "./client-invoices.js";

type Invoice = Awaited<ReturnType<ClientInvoices["find"]>>;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** `10 Dec 2026` */
const longDay = (day: string | null) => (day ? `${day.slice(8, 10)} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}` : "");

/** What the paper says of it: the old one said Unpaid or Paid; one not yet approved must not pass for either. */
export function paperStatus(t: Pick<Invoice, "status" | "state" | "paidAmount" | "balance">, currency: string) {
  if (t.status === "pending") return "DRAFT - not yet approved";
  if (t.status !== "approved") return t.status === "rejected" ? "Rejected" : "Cancelled";
  if (t.state === "paid") return "Paid";
  return t.paidAmount > 0 ? `Partly paid, ${currency} ${figure(t.balance)} left` : "Unpaid";
}

const HEAD: Array<[string, number]> = [["#", 22.68], ["Date", 51.02], ["Plate", 42.52], ["Product/Service", 76.54], ["Qty", 34.02], ["Unit Price", 53.86],
  ["Subtotal", 53.86], ["Discount", 45.35], ["Subsidy", 42.52], ["Net Amount", 53.86], ["Location", 62.36]];
const ROW = 19.843;

/** The payment request a client gets: page 1 sums it up, the pages after list every sale. */
export async function invoicePdf(db: PrismaClient, invoice: Invoice) {
  const [company, client] = await Promise.all([
    reportCompany(db), db.client.findUnique({ where: { id: invoice.client.id }, select: { phone: true } }),
  ]);
  return renderInvoice(invoice, company, client?.phone ?? null, new Date());
}

export async function renderInvoice(t: Invoice, company: ReportCompany, phone: string | null, now: Date) {
  const pdf = new ClassicReport(`Payment request ${t.invoiceNo}`, "portrait");
  const rwf = (n: number, sign = "") => `${sign}${company.currency} ${figure(n)}`;
  const right = 566.93, grey = "#505050";

  pdf.logo(42.52, 42.52, 99.21, 97.2);
  pdf.text(company.name, 552.76 - 2.835, 55.82, { font: "bold", size: 16, color: MAROON, align: "right" });
  [company.address, company.phone && `Phone: ${company.phone}`, company.email && `Email: ${company.email}`, company.website].filter(Boolean)
    .forEach((text, i) => pdf.text(text, 552.76 - 2.835, 67.6 + i * 11.337, { size: 8, color: grey, align: "right" }));
  pdf.line(MARGIN, right, 141.73, MAROON, 1.42);
  pdf.text("PAYMENT REQUEST", pdf.width / 2, 140.05, { font: "bold", size: 18, color: MAROON, align: "center" });

  pdf.text("Invoice Information", 31.18, 156.07, { font: "bold", size: 10, color: MAROON });
  pdf.line(MARGIN, 283.46, 161.57);
  ([["REQUEST No:", t.invoiceNo], ["REQUEST Date:", longDay(t.issuedOn)], ["Status:", paperStatus(t, company.currency)]] as const).forEach(([label, value], i) => {
    pdf.text(label, 31.18, 178.45 + i * 17.008, { font: "bold" });
    pdf.text(pdf.cut(value, 150), 130.39, 178.45 + i * 17.008);
  });
  pdf.box(MARGIN, 144.57, 255.12, 73.7);
  pdf.text("Bill To", 314.65, 156.07, { font: "bold", size: 10, color: MAROON });
  pdf.line(311.81, right, 161.57);
  pdf.text(pdf.cut(t.client.name ?? t.client.clientCode, 249, { font: "bold", size: 10 }), 314.65, 174.5, { font: "bold", size: 10 });
  // The period it bills, both ends.
  const billTo: Array<[string, string]> = [...(phone ? [["Phone:", phone] as [string, string]] : []), ["Date From:", longDay(t.periodFrom)], ["Date To:", longDay(t.periodTo)]];
  billTo.forEach(([label, value], i) => {
    pdf.text(label, 314.65, 187 + i * 12, { font: "bold" });
    pdf.text(value, 375, 187 + i * 12);
  });
  pdf.box(311.81, 144.57, 255.12, 73.7);

  pdf.text("Amount Summary", 45.35, 254.17, { font: "bold", size: 11, color: MAROON });
  pdf.line(42.52, 552.76, 260.79);
  const amount = (label: string, value: string, y: number, l: TextStyle, v: TextStyle, drop = 0.3) => {
    pdf.text(label, 45.35, y, l); pdf.text(value, 549.92, y + drop, { ...v, align: "right" });
  };
  amount("Subtotal:", rwf(t.total), 274.83, {}, { size: 10 });
  amount("Discount:", rwf(t.discount, "- "), 291.83, {}, { font: "bold", size: 10, color: RED });
  amount("Subsidy:", rwf(t.subsidy, "- "), 308.84, {}, { font: "bold", size: 10, color: RED });
  amount("Total Amount:", rwf(t.amountDue), 328.98, { font: "bold", size: 10 }, { font: "bold", size: 14 }, 1.2);
  pdf.box(MARGIN, 226.77, 538.58, 127.56);

  pdf.text("Authorization", pdf.width / 2, 391.35, { font: "bold", size: 10, color: MAROON, align: "center" });
  const mid = 42.52 + 141.73 / 2;
  pdf.text("PREPARED BY", mid, 414.84, { font: "bold", size: 8, align: "center" });
  pdf.text(pdf.cut(`${t.creator.lastName} ${t.creator.firstName}`.trim(), 136, { size: 8 }), mid, 427.6, { size: 8, align: "center" });
  pdf.text("Signature & Date", mid, 452.81, { size: 7, align: "center" });
  pdf.box(42.52, 405.35, 141.73, 51.02);

  // ── Every sale ──
  pdf.page();
  pdf.text("Consumption Details", pdf.width / 2, 58.66, { font: "bold", size: 16, color: MAROON, align: "center" });
  pdf.line(MARGIN, right, 70.87, MAROON, 1.42);
  pdf.text(`Request Ref: ${t.invoiceNo}`, 31.19, 89.16, { color: "#646464" });
  pdf.text(`Generated: ${kigali(now)}`, right - 2.835, 89.16, { color: "#646464", align: "right" });
  let y = 107.72, x = MARGIN;
  for (const [name, w] of HEAD) { pdf.cell(x, y, w, 22.68, name, { font: "bold", size: 8, color: "#ffffff", fill: MAROON, border: MAROON, align: "center" }); x += w; }
  y += 22.67;
  for (const [i, l] of t.lines.filter((row) => !row.rejected).entries()) {
    if (i % 50 === 49) await breathe();
    if (y + ROW > pdf.height - FOOT - 0.05) { pdf.page(); y = MARGIN; }
    const cells: Array<[string, TextStyle["align"]]> = [
      [String(i + 1), "center"], [kigali(l.saleDate).slice(0, 10), "center"], [l.plate ?? "", "left"], [l.product, "left"],
      [l.quantity ? figure(l.quantity, 1) : "", "center"], [l.unitPrice ? figure(l.unitPrice, Number.isInteger(l.unitPrice) ? 0 : 2) : "", "right"],
      [figure(l.amount), "right"], [figure(l.discount), "right"], [figure(l.subsidy), "right"], [figure(l.amount - l.discount - l.subsidy), "right"], [l.siteName ?? "", "left"],
    ];
    x = MARGIN;
    cells.forEach(([text, align], c) => {
      const w = HEAD[c]![1];
      // The old paper let a long site name run over the edge: here it is made to fit.
      let size = 6.5;
      while (size > 5 && pdf.measure(text, { size }) > w - 4.5) size -= 0.25;
      pdf.cell(x, y, w, ROW, pdf.cut(text, w - 3, { size }), { size, align, fill: i % 2 ? "#f8f9fa" : "#ffffff" });
      x += w;
    });
    y += ROW;
  }
  y += 22.68;
  if (y + 127.56 > pdf.height - FOOT) { pdf.page(); y = MARGIN; }
  pdf.box(297.64, y, 269.29, 127.56, { fill: "#fafafc", border: MAROON, width: 1.42 });
  const sum = (label: string, value: string, dy: number, l: TextStyle, v: TextStyle) => {
    pdf.text(label, 314.65, y + dy, l); pdf.text(value, 535.75, y + dy, { ...v, align: "right" });
  };
  sum("Grand Total:", rwf(t.total), 28.51, { size: 10 }, { size: 10 });
  sum("Total Discount:", rwf(t.discount, "- "), 51.19, { size: 10 }, { font: "bold", size: 10, color: RED });
  sum("Total Subsidy:", rwf(t.subsidy, "- "), 73.87, { font: "bold", size: 10 }, { font: "bold", size: 10, color: RED });
  sum("Net to be Paid:", rwf(t.amountDue), 99.68, { font: "bold", size: 11 }, { font: "bold", size: 11 });
  return pdf.finish();
}
