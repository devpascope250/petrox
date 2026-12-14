import PDFDocument from "pdfkit";
import path from "node:path";
import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";

/**
 * The payment request and the subsidy report as the old system printed them.
 * Its PDFs came out of FPDF; every position, size and colour used with this was
 * read off two of those files. Points, from the top of the page down.
 */
export const MAROON = "#842a3b", RED = "#dc3545", GREY = "#b4b4b4", MARGIN = 28.35;
/** No row goes lower than this far from the foot of the page. */
export const FOOT = 56.69;
const PAD = 2.835, LOGO = path.join(process.cwd(), "assets", "letterhead", "logo-report.png");

type Font = "regular" | "bold" | "italic";
const FONTS: Record<Font, string> = { regular: "Helvetica", bold: "Helvetica-Bold", italic: "Helvetica-Oblique" };
export interface TextStyle { font?: Font; size?: number; color?: string; align?: "left" | "center" | "right" }

export class ClassicReport {
  readonly doc: InstanceType<typeof PDFDocument>;
  private chunks: Buffer[] = [];
  private finished: Promise<Buffer>;
  readonly width: number;
  readonly height: number;

  constructor(title: string, layout: "portrait" | "landscape") {
    this.doc = new PDFDocument({ size: "A4", layout, margin: 0, autoFirstPage: false, bufferPages: true, info: { Title: title } });
    [this.width, this.height] = layout === "portrait" ? [595.28, 841.89] : [841.89, 595.28];
    this.finished = new Promise((resolve, reject) => {
      this.doc.on("data", (chunk: Buffer) => this.chunks.push(chunk));
      this.doc.on("end", () => resolve(Buffer.concat(this.chunks)));
      this.doc.on("error", reject);
    });
    this.page();
  }

  page() { this.doc.addPage().lineCap("square"); }

  finish() { this.doc.end(); return this.finished; }

  private widths = new Map<string, number>();
  private using(font: Font, size: number) {
    this.doc.font(FONTS[font]).fontSize(size);
    // pdfkit tightens pairs like "VA"; FPDF did not.
    const metrics = (this.doc as unknown as { _font?: { font?: { getKernPair?: () => number } } })._font?.font;
    if (metrics?.getKernPair) metrics.getKernPair = () => 0;
  }

  /** How wide it prints. A month of sales repeats the same names thousands of times: each is measured once. */
  measure(text: string, { font = "regular", size = 9 }: TextStyle = {}) {
    const key = `${font}|${size}|${text}`;
    let w = this.widths.get(key);
    if (w === undefined) { this.using(font, size); w = this.doc.widthOfString(text); this.widths.set(key, w); }
    return w;
  }

  /** Text by its baseline; `right` ends it at x, `center` centres it there. */
  text(text: string, x: number, y: number, style: TextStyle = {}) {
    if (!text) return;
    const w = this.measure(text, style);
    const at = style.align === "right" ? x - w : style.align === "center" ? x - w / 2 : x;
    this.using(style.font ?? "regular", style.size ?? 9);
    this.doc.fillColor(style.color ?? "#000000").text(text, at, y, { lineBreak: false, baseline: "alphabetic" });
  }

  /** As much of it as fits, ending in `..` when something was left off. */
  cut(text: string, room: number, style: TextStyle = {}) {
    if (this.measure(text, style) <= room) return text;
    const key = `${style.font}|${style.size}|${room}|${text}`, done = this.cuts.get(key);
    if (done) return done;
    let kept = text;
    while (kept && this.measure(`${kept}..`, style) > room) kept = kept.slice(0, -1);
    this.cuts.set(key, `${kept}..`);
    return `${kept}..`;
  }
  private cuts = new Map<string, string>();

  line(x1: number, x2: number, y: number, color = MAROON, width = 0.57) {
    this.doc.lineWidth(width).strokeColor(color).moveTo(x1, y).lineTo(x2, y).stroke();
  }

  box(x: number, y: number, w: number, h: number, { fill, border = GREY, width = 0.57 }: { fill?: string; border?: string; width?: number } = {}) {
    this.doc.lineWidth(width).rect(x, y, w, h);
    if (fill) this.doc.fillAndStroke(fill, border); else this.doc.strokeColor(border).stroke();
  }

  /** A table cell: its box, and its text in the middle of its height. */
  cell(x: number, y: number, w: number, h: number, text: string, { fill, border, ...style }: TextStyle & { fill?: string; border?: string } = {}) {
    this.box(x, y, w, h, { fill, border });
    const at = style.align === "right" ? x + w - PAD : style.align === "center" ? x + w / 2 : x + PAD;
    this.text(text, at, y + h / 2 + 0.3 * (style.size ?? 9), style);
  }

  logo(y: number, x: number, w: number, h: number) {
    try { this.doc.image(LOGO, x, y, { width: w, height: h }); } catch { /* the page still names the company */ }
  }
}

/** Who the papers come from, as set in Company Settings. */
export async function reportCompany(db: PrismaClient) {
  const c = await db.companySettings.findFirst({ select: { companyName: true, address: true, phone: true, email: true, taxId: true, website: true, currency: true } });
  return {
    name: c?.companyName || "IKWIM ENERGIES", address: c?.address ?? "", phone: c?.phone ?? "", email: c?.email ?? "", taxId: c?.taxId ?? "",
    website: (c?.website ?? "").replace(/^https?:\/\//i, "").replace(/\/+$/, ""), currency: c?.currency || "RWF",
  };
}
export type ReportCompany = Awaited<ReturnType<typeof reportCompany>>;

/** Lets other requests through: a long report is drawn in pieces, never in one go. */
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

export const figure = (n: number, decimals = 2) => {
  const text = n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return /^-[0.,]+$/.test(text) ? text.slice(1) : text;
};
/** A moment as the clock in Kigali showed it: `2026-12-07 05:44:03`. */
export const kigali = (at: Date) => new Date(at.getTime() + 2 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
/** `07/12/2026` from `2026-12-07…`. */
export const slashed = (day: string) => day.slice(0, 10).split("-").reverse().join("/");
