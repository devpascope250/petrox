import PDFDocument from "pdfkit";

/**
 * The old system's day sheets, drawn as it drew them. Its PDFs came out of
 * dompdf; every measure here (margins, row heights, where the text sits in a
 * row, the greys, the line width) was read off two of those files, so a sheet
 * from this system and one from the old can be laid on top of each other.
 * Points, from the top of the page down.
 */
export interface SheetCell {
  t: string;
  bold?: boolean;
  /** The light grey the old sheets put behind labels and headings. */
  fill?: boolean;
  span?: number;
  rowSpan?: number;
  size?: number;
  /** Small letter raised after the text: `CUVE Nº`. */
  sup?: string;
}
export interface SheetStyle {
  regular: string; bold: string; ink: string;
  /** Between two lines of one cell. */
  leading: number;
  minRow: number;
  /** From the top of a line of text to its baseline. */
  ascent: number;
}
/** Feuille de Tour – Bay: Helvetica. */
export const BAY_STYLE: SheetStyle = { regular: "Helvetica", bold: "Helvetica-Bold", ink: "#1f1f1f", leading: 9.1575, minRow: 12.9075, ascent: 7.326 };
/** Feuille de Tour – Piste: Times, taller rows. */
export const PISTE_STYLE: SheetStyle = { regular: "Times-Roman", bold: "Times-Bold", ink: "#000000", leading: 7.425, minRow: 17.25, ascent: 5.946 };

export const PAGE = { width: 595.28, height: 841.89, left: 34.016, right: 561.264, top: 34.391 };
const SIZE = 7.5, LINE = 0.75, GREY = "#f2f2f2", PAD = 3.375;
/** No table row goes lower than this. */
const FLOOR = 797;

export class Sheet {
  readonly doc: InstanceType<typeof PDFDocument>;
  private chunks: Buffer[] = [];
  private finished: Promise<Buffer>;

  constructor(private style: SheetStyle, title: string, private onPage: (sheet: Sheet) => void = () => {}) {
    this.doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, bufferPages: true, info: { Title: title } });
    this.finished = new Promise((resolve, reject) => {
      this.doc.on("data", (chunk: Buffer) => this.chunks.push(chunk));
      this.doc.on("end", () => resolve(Buffer.concat(this.chunks)));
      this.doc.on("error", reject);
    });
    this.page();
  }

  page() { this.doc.addPage(); }

  /** Every page gets its overprint last, so it lies over the tables as before. */
  finish() {
    const { start, count } = this.doc.bufferedPageRange();
    for (let i = start; i < start + count; i++) { this.doc.switchToPage(i); this.onPage(this); }
    this.doc.end();
    return this.finished;
  }

  width(t: string, { bold = false, size = SIZE, font = bold ? this.style.bold : this.style.regular }: { bold?: boolean; size?: number; font?: string } = {}) {
    this.doc.font(font).fontSize(size);
    // pdfkit tightens pairs like "VA"; the old sheets did not, and lines would break elsewhere.
    const metrics = (this.doc as unknown as { _font?: { font?: { getKernPair?: () => number } } })._font?.font;
    if (metrics?.getKernPair) metrics.getKernPair = () => 0;
    return this.doc.widthOfString(t);
  }

  /** Text by its baseline; `right` ends it there, `center` centres it on that x. */
  text(t: string, x: number, y: number, o: { bold?: boolean; size?: number; font?: string; color?: string; align?: "right" | "center"; spacing?: number } = {}) {
    if (!t) return;
    const spacing = o.spacing ?? 0;
    const w = this.width(t, o) + spacing * t.length;
    const at = o.align === "right" ? x - w : o.align === "center" ? x - w / 2 : x;
    this.doc.fillColor(o.color ?? this.style.ink).text(t, at, y, { lineBreak: false, baseline: "alphabetic", characterSpacing: spacing });
  }

  line(x1: number, y1: number, x2: number, y2: number, color = "#000000", width = LINE) {
    this.doc.lineWidth(width).strokeColor(color).moveTo(x1, y1).lineTo(x2, y2).stroke();
  }

  private wrap(cell: SheetCell, room: number) {
    const lines: string[] = [];
    for (const part of cell.t.split("\n")) {
      let line = "";
      const put = (piece: string, glue: string) => {
        if (!line) line = piece;
        else if (this.width(line + glue + piece, cell) <= room + 0.05) line += glue + piece;
        else { lines.push(line); line = piece; }
      };
      for (const word of part.split(" ")) {
        if (this.width(word, cell) <= room) { put(word, " "); continue; }
        // A word wider than its column: broken where it must.
        let glue = " ";
        for (const ch of word) {
          if (line && this.width(line + glue + ch, cell) > room) { lines.push(line); line = ch; }
          else line += (line ? glue : "") + ch;
          glue = "";
        }
      }
      lines.push(line);
    }
    return lines;
  }

  /**
   * A bordered table. `x` is where its vertical lines stand, `groups` its rows,
   * grouped where cells span rows (a group is never split over two pages);
   * `head` is drawn again on every page it runs on to. Returns where it ends.
   */
  table(top: number, x: number[], groups: SheetCell[][][], head?: SheetCell[][], onBreak?: (sheet: Sheet) => number): number {
    let y = top;
    if (head) y = this.group(y, x, head);
    for (const rows of groups) {
      const tall = this.heights(x, rows).reduce((a, b) => a + b, 0);
      if (y + tall > FLOOR) {
        this.page();
        y = onBreak ? onBreak(this) : PAGE.top;
        if (head) y = this.group(y, x, head);
      }
      y = this.group(y, x, rows);
    }
    return y;
  }

  private place(x: number[], rows: SheetCell[][]) {
    const taken = rows.map(() => new Set<number>());
    return rows.flatMap((row, r) => {
      let col = 0;
      return row.map((cell) => {
        while (taken[r]!.has(col)) col++;
        const span = cell.span ?? 1, down = cell.rowSpan ?? 1;
        for (let i = r; i < r + down; i++) for (let c = col; c < col + span; c++) taken[i]?.add(c);
        const left = x[col]!, right = x[col + span]!;
        col += span;
        return { cell, r, down, left, right, lines: this.wrap(cell, right - left - 2 * PAD + 0.4) };
      });
    });
  }

  private heights(x: number[], rows: SheetCell[][]) {
    const h = rows.map(() => this.style.minRow);
    for (const p of this.place(x, rows)) if (p.down === 1) h[p.r] = Math.max(h[p.r]!, p.lines.length * this.style.leading + 3.75);
    return h;
  }

  private group(top: number, x: number[], rows: SheetCell[][]) {
    const h = this.heights(x, rows);
    const at = (r: number) => top + h.slice(0, r).reduce((a, b) => a + b, 0);
    for (const { cell, r, down, left, right, lines } of this.place(x, rows)) {
      const y1 = at(r), y2 = at(r + down);
      if (cell.fill) this.doc.rect(left + LINE / 2, y1 + LINE / 2, right - left - LINE, y2 - y1 - LINE).fill(GREY);
      this.doc.lineWidth(LINE).strokeColor("#000000").rect(left, y1, right - left, y2 - y1).stroke();
      const first = y1 + (y2 - y1 - lines.length * this.style.leading) / 2 + this.style.ascent;
      lines.forEach((line, i) => this.text(line, left + PAD, first + i * this.style.leading, cell));
      if (cell.sup) this.text(cell.sup, left + PAD + this.width(lines[0]!, cell), first - 2.7, cell);
    }
    return at(rows.length);
  }
}

// ── Figures, as the old sheets wrote them ─────────────────────────────────

export const fixed = (n: number, decimals = 2) =>
  (Object.is(n, -0) ? 0 : n).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).replace(/^-(0(?:\.0+)?)$/, "$1");
/** `29,400` — with decimals only when there are some. */
export const whole = (n: number) => (Math.abs(n - Math.round(n)) < 0.005 ? fixed(n, 0) : fixed(n));
export const frw = (n: number) => `${fixed(n)} FRW`;
export const KIGALI = 2 * 3600_000;

/** How a pack reads on the old reports: `12X1L` is 12 of `1L`; a litre is `L`; a piece has no unit. */
export function packOf(code: string) {
  const m = /^\s*(\d+)\s*X\s*(.+)$/i.exec(code);
  if (m) return { count: m[1]!, bottle: m[2]!.trim() };
  return { count: "1", bottle: code === "LT" ? "L" : /^(PC|PCS|PIECE)S?$/i.test(code) ? "" : code };
}
