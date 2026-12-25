import { RIG_SNAPSHOT_SELECT, overlayRig } from "../../shared/trips/rig-snapshot.js";
import PDFDocument from "pdfkit";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { imageAddressesIn, preloadUploadImages, uploadPath, type DocumentCompany } from "../central stock Orders/loading-order-document.js";
import { SIGNED_TYPES, authorizationState } from "./b2b-authorization.js";

type Doc = InstanceType<typeof PDFDocument>;

const RED = "#ea2a46";
const INK = "#111111";

const litres = (value: unknown) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
const dash = (value: string | null | undefined) => (value && value.trim()) || "—";

/** `November 30th, 2026` — the date as the Transfer form writes it. */
function longDate(date: Date) {
  const d = date.getDate();
  const suffix = d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th";
  return `${date.toLocaleDateString("en-US", { month: "long" })} ${d}${suffix}, ${date.getFullYear()}`;
}
const shortDate = (date: Date) => date.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" });

/** What the company prints its documents under: its saved profile, else the configured name. */
export async function documentCompany(db: PrismaClient, fallbackName: string): Promise<DocumentCompany> {
  const settings = await db.companySettings.findFirst({
    orderBy: { updatedAt: "desc" },
    select: { companyName: true, address: true, phone: true, email: true, taxId: true, logoPath: true, website: true },
  });
  return {
    name: settings?.companyName || fallbackName,
    address: settings?.address ?? null, phone: settings?.phone ?? null, email: settings?.email ?? null,
    taxId: settings?.taxId ?? null, logoPath: settings?.logoPath ?? null, website: settings?.website ?? null,
  };
}

/** Everything the document prints, read in one go. TRANSFER and RE-EXPORT only. */
export async function b2bOrderForDocument(db: PrismaClient, id: string) {
  const order = await db.b2BOrder.findUnique({
    where: { id },
    select: {
      id: true, orderNo: true, documentNo: true, type: true, status: true, createdAt: true,
      truckPlate: true, trailerPlate: true, driverName: true, driverPhone: true, sealsCount: true,
      client: { select: { name: true, tinNumber: true, location: true, address: true, phone: true } },
      lines: {
        orderBy: { createdAt: "asc" },
        select: {
          baseQuantity: true,
          item: { select: { name: true } },
          draws: {
            orderBy: { createdAt: "asc" },
            select: {
              quantity: true,
              centralStock: {
                select: {
                  receiptNumber: true, sdReference: true, truckNumber: true,
                  deport: { select: { name: true } },
                  // The truck the fuel came in on, as nominated.
                  t1Validation: { select: { nomination: { select: { ...RIG_SNAPSHOT_SELECT, driverVehicle: { select: {
                    vechile: { select: { truckNumber: true, trailerNumber: true } },
                  } } } } } },
                },
              },
            },
          },
        },
      },
    },
  });
  // Each trip as it was raised, not today's truck — see rig-snapshot.ts.
  overlayRig(order);
  if (!order) throw new NotFoundError("B2B order");
  if (!(SIGNED_TYPES as readonly string[]).includes(order.type)) {
    throw new BusinessError("NO_DOCUMENT", "Only Transfer and Re-Export orders have a printed document");
  }
  return { ...order, authorization: await authorizationState(db, order) };
}

export type B2BOrderDocumentData = Awaited<ReturnType<typeof b2bOrderForDocument>>;

/**
 * One row per receipt the fuel is taken from: the product, its A.A. (receipt
 * number), its customs reference (DTDR — the receipt's `sdReference`), the
 * truck it came in on and the litres. Before release the receipts are not
 * chosen yet, so each product is one row with those columns blank.
 */
function rowsOf(order: B2BOrderDocumentData) {
  return order.lines.flatMap((line) => {
    if (line.draws.length === 0) {
      return [{ product: line.item.name, aa: "", dtdr: "", truck: "", depot: null as string | null, quantity: Number(line.baseQuantity) }];
    }
    return line.draws.map((draw) => {
      const stock = draw.centralStock;
      const rig = stock.t1Validation?.nomination?.driverVehicle?.vechile;
      return {
        product: line.item.name,
        aa: dash(stock.receiptNumber),
        dtdr: dash(stock.sdReference),
        truck: rig ? `${rig.truckNumber} / ${rig.trailerNumber}` : dash(stock.truckNumber),
        depot: stock.deport.name,
        quantity: Number(draw.quantity),
      };
    });
  });
}

/* ------------------------------------------------------------------------ */
/* Letterhead                                                                */
/* ------------------------------------------------------------------------ */

/** Where the body may run between: below the letterhead, above the footer. */
const HEADER_BOTTOM = 112;
const FOOTER_TOP_FROM_BOTTOM = 72;
const footerTop = (doc: Doc) => doc.page.height - FOOTER_TOP_FROM_BOTTOM;

/**
 * The company's letterhead, taken from its own Word form
 * (`FORMS- IMS -LOADING ORDER).docx`) by `scripts/extract-letterhead.py`: the
 * logo, the red and grey bars, the footer's icon tiles and its contact lines,
 * each at the position, size and colour Word gives it. x is from the left text
 * margin; header y from the top of the page, footer y from the bottom.
 */
interface LetterheadItem {
  kind: "image" | "shape" | "text";
  x: number; y: number; w: number; h: number;
  file?: string; fill?: string; paths?: string[]; lines?: string[];
}
interface LetterheadSpec {
  contentWidth: number;
  header: LetterheadItem[];
  footer: LetterheadItem[];
  text: { size: number; color: string };
}

const LETTERHEAD_DIR = path.join(process.cwd(), "assets", "letterhead");
let letterheadSpec: LetterheadSpec | null | undefined;

/** Read once; null when the assets are missing, which falls back to a plain header. */
function loadLetterhead(): LetterheadSpec | null {
  if (letterheadSpec !== undefined) return letterheadSpec;
  try {
    letterheadSpec = JSON.parse(readFileSync(path.join(LETTERHEAD_DIR, "letterhead.json"), "utf8")) as LetterheadSpec;
  } catch {
    letterheadSpec = null;
  }
  return letterheadSpec;
}

/** The side margins that make the text width the Word form's, so nothing is stretched. */
export function pageMargin() {
  const spec = loadLetterhead();
  return spec ? (595.28 - spec.contentWidth) / 2 : 56;
}

function drawItems(doc: Doc, spec: LetterheadSpec, items: LetterheadItem[], fromBottom: boolean) {
  const left = doc.page.margins.left;
  for (const item of items) {
    const x = left + item.x;
    const y = fromBottom ? doc.page.height - item.y : item.y;
    if (item.kind === "shape" && item.paths) {
      doc.save().translate(x, y);
      for (const d of item.paths) doc.path(d).fill(item.fill ?? "#000000");
      doc.restore();
    } else if (item.kind === "image" && item.file) {
      try { doc.image(path.join(LETTERHEAD_DIR, item.file), x, y, { width: item.w, height: item.h }); } catch { /* without it */ }
    } else if (item.kind === "text" && item.lines) {
      doc.font("Helvetica").fontSize(spec.text.size).fillColor(spec.text.color);
      item.lines.forEach((line, index) => {
        doc.text(line, x, y + index * (spec.text.size + 2.5), { lineBreak: false });
      });
    }
  }
}

/** The letterhead's top: the logo and the bars beside it. */
function letterhead(doc: Doc, company: DocumentCompany) {
  const spec = loadLetterhead();
  if (spec) return drawItems(doc, spec, spec.header, false);
  // Without the assets: the company's own logo or name, so the page still says who issued it.
  const left = doc.page.margins.left;
  const logo = uploadPath(company.logoPath);
  if (logo) {
    try { doc.image(logo, left, 16, { fit: [92, 92] }); return; } catch { /* name instead */ }
  }
  doc.font("Helvetica-Bold").fontSize(16).fillColor(RED).text(company.name, left, 64, { lineBreak: false });
}

/** The letterhead's foot: the bars, and the contact lines under their icons. */
function footer(doc: Doc, company: DocumentCompany) {
  const spec = loadLetterhead();
  if (spec) return drawItems(doc, spec, spec.footer, true);
  const left = doc.page.margins.left;
  const contact = [company.phone, company.email, company.address].filter(Boolean).join("   ·   ");
  if (contact) {
    doc.font("Helvetica").fontSize(8).fillColor("#666666").text(contact, left, doc.page.height - 40, { lineBreak: false });
  }
}

/* ------------------------------------------------------------------------ */
/* Tables and signatures                                                     */
/* ------------------------------------------------------------------------ */

interface Column { label: string; width: number; align?: "left" | "right" | "center" }

/** A bordered table; rows grow to fit what they hold. Returns the y below it. */
function table(doc: Doc, x: number, y: number, columns: Column[], rows: string[][], options: { bold?: boolean; minRows?: number } = {}) {
  const pad = 4;
  const drawRow = (cells: string[], bold: boolean) => {
    doc.font(bold ? "Times-Bold" : "Times-Roman").fontSize(10);
    const height = Math.max(18, ...cells.map((cell, index) =>
      doc.heightOfString(cell || " ", { width: columns[index]!.width - pad * 2 }) + pad * 2));
    let cx = x;
    columns.forEach((column, index) => {
      doc.rect(cx, y, column.width, height).lineWidth(0.8).strokeColor("#000000").stroke();
      doc.fillColor(INK).text(cells[index] ?? "", cx + pad, y + pad, { width: column.width - pad * 2, align: column.align ?? "left" });
      cx += column.width;
    });
    y += height;
  };
  drawRow(columns.map((column) => column.label), true);
  rows.forEach((row) => drawRow(row, Boolean(options.bold)));
  // Blank rows below, as the paper form has, so a short order still reads as the form.
  for (let index = rows.length; index < (options.minRows ?? 0); index += 1) drawRow(columns.map(() => ""), false);
  return y;
}

/**
 * One signature slot per authorizer level, in level order. The image and the
 * name are printed only once **every** level has signed — a half-signed order
 * is a working paper, not a release — and from the copy taken as each signed.
 */
function signatureSlot(
  doc: Doc, x: number, y: number, width: number,
  slot: B2BOrderDocumentData["authorization"]["slots"][number], index: number, complete: boolean,
  style: "transfer" | "reExport",
) {
  const signed = complete && slot.signature;
  doc.font("Helvetica-Bold").fontSize(10).fillColor(INK);
  if (style === "transfer") {
    doc.text(`(${index + 1})AUTHORIZER`, x, y, { width });
    doc.font("Helvetica").fontSize(7.5).fillColor("#555555").text(slot.roleName, x, y + 12, { width });
    const image = signed ? uploadPath(slot.signature!.signatureUrl) : null;
    if (image) { try { doc.image(image, x, y + 24, { fit: [width - 8, 38] }); } catch { /* without it */ } }
    doc.moveTo(x, y + 66).lineTo(x + width - 8, y + 66).lineWidth(0.6).strokeColor("#888888").stroke();
    doc.font("Helvetica").fontSize(8).fillColor(INK).text(signed ? slot.signature!.signedName : " ", x, y + 70, { width });
    return y + 84;
  }
  doc.font("Times-Bold").fontSize(12).text(`(${index + 1})  AUTHORIZED BY`, x, y, { width });
  doc.font("Helvetica").fontSize(7.5).fillColor("#555555").text(slot.roleName, x + 18, y + 15, { width });
  doc.font("Times-Bold").fontSize(11).fillColor(INK);
  doc.text("Name", x + 18, y + 30);
  doc.text(signed ? slot.signature!.signedName : "______________________", x + 80, y + 30, { width: width - 80 });
  doc.text("Signature", x + 18, y + 48);
  const image = signed ? uploadPath(slot.signature!.signatureUrl) : null;
  if (image) {
    try { doc.image(image, x + 80, y + 40, { fit: [width - 90, 30] }); } catch { /* without it */ }
  } else {
    doc.text("______________________", x + 80, y + 48, { width: width - 80 });
  }
  return y + 76;
}

/* ------------------------------------------------------------------------ */
/* The two documents                                                         */
/* ------------------------------------------------------------------------ */

function renderTransfer(doc: Doc, order: B2BOrderDocumentData, company: DocumentCompany) {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const rows = rowsOf(order);
  const auth = order.authorization;

  // Title block, top right.
  const titleX = left + width * 0.6;
  doc.font("Helvetica-Bold").fontSize(17).fillColor(INK);
  doc.text("PRODUCT\nTRANSFER", titleX, HEADER_BOTTOM + 8, { width: width * 0.4 });
  doc.text(`Ref.\n${order.documentNo ?? order.orderNo}`, titleX, doc.y, { width: width * 0.4 });
  doc.text(`Date: ${longDate(order.createdAt)}`, titleX, doc.y, { width: width * 0.4 });
  if (order.status === "pending" && !auth.complete) {
    doc.font("Helvetica").fontSize(8).fillColor("#b45309").text(`Not yet authorized (${auth.signedCount}/${auth.requiredCount})`, titleX, doc.y + 2);
  }
  const afterTitle = doc.y;

  // Loading site, left.
  const depots = [...new Set(rows.map((row) => row.depot).filter(Boolean))];
  doc.font("Helvetica-Bold").fontSize(12).fillColor(INK);
  doc.text("LOADING SITE", left, Math.max(afterTitle - 30, 250));
  doc.text(depots.length ? depots.join(", ").toUpperCase() : "To be chosen at release", left, doc.y, { width: width * 0.55 });

  // From / To, right.
  let y = Math.max(doc.y, afterTitle) + 24;
  const blockX = left + width * 0.52;
  const blockW = width * 0.48;
  doc.font("Times-Bold").fontSize(12.5).fillColor(INK);
  doc.text(`From ${company.name.toUpperCase()}`, blockX, y, { width: blockW });
  if (company.taxId) doc.text(`Tin: ${company.taxId}`, blockX, doc.y, { width: blockW });
  doc.text("To", blockX, doc.y, { width: blockW * 0.6, align: "center" });
  doc.text("Customer loading address", blockX, doc.y, { width: blockW });
  doc.text(dash(order.client?.name), blockX, doc.y, { width: blockW });
  if (order.client?.tinNumber) doc.text(`Tin: ${order.client.tinNumber}`, blockX, doc.y, { width: blockW });
  const address = [order.client?.address, order.client?.location].filter(Boolean).join(", ");
  if (address) doc.text(address, blockX, doc.y, { width: blockW });
  y = doc.y + 22;

  // The products, one row per receipt.
  const tableW = width * 0.92;
  const tableX = left + (width - tableW) / 2;
  const columns: Column[] = [
    { label: "No", width: tableW * 0.07 },
    { label: "Product", width: tableW * 0.15 },
    { label: "No A.A.", width: tableW * 0.24 },
    { label: "Customs Ref./ DTDR", width: tableW * 0.23 },
    { label: "Truck", width: tableW * 0.17 },
    { label: "Quantity (Lts)", width: tableW * 0.14, align: "right" },
  ];
  y = table(doc, tableX, y, columns,
    rows.map((row, index) => [String(index + 1), row.product, row.aa, row.dtdr, row.truck, litres(row.quantity)]),
    { minRows: 3 });
  // TOTAL row: label across all but the last column.
  const total = rows.reduce((sum, row) => sum + row.quantity, 0);
  const labelW = columns.slice(0, -1).reduce((sum, column) => sum + column.width, 0);
  doc.rect(tableX, y, labelW, 24).lineWidth(1.4).stroke();
  doc.rect(tableX + labelW, y, columns.at(-1)!.width, 24).lineWidth(1.4).stroke();
  doc.font("Times-Bold").fontSize(11).fillColor(INK);
  doc.text("TOTAL", tableX + columns[0]!.width + 4, y + 6);
  doc.text(litres(total), tableX + labelW + 4, y + 6, { width: columns.at(-1)!.width - 8, align: "right" });
  y += 40;

  // Who signs: the company's authorizers, level by level, and the consignee.
  // One page: the signatures go where the table ends, never onto a page of their own.
  y = Math.min(y, footerTop(doc) - 150);
  doc.font("Helvetica-Bold").fontSize(12).fillColor(INK).text(`${company.name.toUpperCase()}`, left, y, { width: width * 0.55 });
  doc.font("Times-Bold").fontSize(12.5).text("CONSIGNEE", left + width * 0.6, y);
  y += 26;
  if (auth.slots.length === 0) {
    doc.font("Helvetica-Oblique").fontSize(8.5).fillColor("#777777").text("No steps are set for Transfer orders on the Approvals page.", left, y);
  }
  const slotW = Math.min(150, (width * 0.58) / Math.max(1, Math.min(auth.slots.length, 3)));
  let slotY = y;
  auth.slots.forEach((slot, index) => {
    const column = index % 3;
    if (column === 0 && index > 0) slotY += 90;
    signatureSlot(doc, left + column * slotW, slotY, slotW, slot, index, auth.complete, "transfer");
  });
  // The consignee signs on paper.
  doc.moveTo(left + width * 0.6, y + 66).lineTo(right, y + 66).lineWidth(0.6).strokeColor("#888888").stroke();
}

function renderReExport(doc: Doc, order: B2BOrderDocumentData, company: DocumentCompany) {
  const left = doc.page.margins.left - 12;
  const right = doc.page.width - doc.page.margins.right + 12;
  const width = right - left;
  const rows = rowsOf(order);
  const auth = order.authorization;
  const boxTop = HEADER_BOTTOM + 14;
  // Ends clear of the footer's bars, as on the paper form.
  const boxBottom = footerTop(doc) - 6;

  doc.font("Times-Bold").fontSize(20).fillColor(INK).text("LOADING ORDER", left, boxTop + 8, { width, align: "center" });
  // The order's own number under the title, where the form had its type.
  doc.font("Helvetica-Bold").fontSize(11).text(`Order No: ${order.documentNo ?? order.orderNo}`, left, doc.y + 2, { width, align: "center" });
  if (order.status === "pending" && !auth.complete) {
    doc.font("Helvetica").fontSize(8).fillColor("#b45309")
      .text(`Not yet authorized (${auth.signedCount}/${auth.requiredCount})`, left, doc.y + 2, { width, align: "center" });
  }

  // Consignee left, date / number / depot right.
  let y = doc.y + 26;
  const depots = [...new Set(rows.map((row) => row.depot).filter(Boolean))];
  doc.font("Times-Bold").fontSize(12).fillColor(INK).text("Customer/Consignee details :", left + 8, y, { width: width * 0.6 });
  doc.font("Times-Roman").fontSize(11);
  const consignee = [
    order.client?.name, order.client?.tinNumber && `TIN: ${order.client.tinNumber}`,
    [order.client?.address, order.client?.location].filter(Boolean).join(", "), order.client?.phone,
  ].filter(Boolean) as string[];
  doc.text(consignee.join("\n"), left + 8, doc.y + 2, { width: width * 0.58 });
  const leftEnd = doc.y;
  // Each line placed below the one before, so a long number or several depots
  // push the next line down instead of printing over it.
  const factsX = left + width * 0.56;
  const factLabelW = 88;
  const valueW = right - factsX - factLabelW - 8;
  doc.font("Times-Bold").fontSize(12);
  let factY = y;
  const fact = (label: string, value: string) => {
    const text = `: ${value}`;
    doc.text(label, factsX, factY, { width: factLabelW });
    doc.text(text, factsX + factLabelW, factY, { width: valueW });
    factY += Math.max(18, doc.heightOfString(text, { width: valueW }) + 4);
  };
  fact("Date", shortDate(order.createdAt));
  fact("Loading depot", depots.length ? depots.join(", ") : "—");
  y = Math.max(leftEnd, factY) + 22;

  // One row per receipt, each on the order's truck.
  const columns: Column[] = [
    { label: "Truck No", width: width * 0.13 },
    { label: "Trailer No", width: width * 0.11 },
    { label: "Driver name &Tel.", width: width * 0.17 },
    { label: "Product", width: width * 0.1 },
    { label: "A.A No", width: width * 0.13 },
    { label: "Customs Ref./ DTDR", width: width * 0.15 },
    { label: "Nr of seals", width: width * 0.08, align: "center" },
    { label: "Quantity (Lts)", width: width * 0.13, align: "right" },
  ];
  const driver = [order.driverName, order.driverPhone].filter(Boolean).join("\n");
  y = table(doc, left, y, columns, rows.map((row) => [
    dash(order.truckPlate), dash(order.trailerPlate), driver || "—", row.product, row.aa, row.dtdr,
    order.sealsCount ? String(order.sealsCount) : "—", litres(row.quantity),
  ]), { minRows: 4 });
  const total = rows.reduce((sum, row) => sum + row.quantity, 0);
  const labelW = columns.slice(0, -1).reduce((sum, column) => sum + column.width, 0);
  doc.rect(left, y, labelW, 22).lineWidth(0.8).stroke();
  doc.rect(left + labelW, y, columns.at(-1)!.width, 22).stroke();
  doc.font("Times-Bold").fontSize(12).fillColor(INK).text("TOTAL QUANTITY", left, y + 5, { width: labelW, align: "center" });
  doc.text(litres(total), left + labelW + 4, y + 5, { width: columns.at(-1)!.width - 8, align: "right" });
  y += 22;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(1.4).stroke();

  // Authorized signatures, alternating left and right, then the stamp.
  y += 10;
  doc.font("Times-Bold").fontSize(13).text("AUTHORIZED SIGNATURES", left + 8, y);
  y += 34;
  if (auth.slots.length === 0) {
    doc.font("Helvetica-Oblique").fontSize(8.5).fillColor("#777777").text("No steps are set for Re-Export orders on the Approvals page.", left + 8, y);
    y += 20;
  }
  const half = width / 2;
  auth.slots.forEach((slot, index) => {
    const onRight = index % 2 === 1;
    const slotY = y + Math.floor(index / 2) * 100 + (onRight ? 50 : 0);
    signatureSlot(doc, left + 10 + (onRight ? half : 0), slotY, half - 20, slot, index, auth.complete, "reExport");
  });
  const stampY = Math.min(boxBottom - 30, y + Math.ceil(auth.slots.length / 2) * 100 + 30);
  doc.font("Times-Bold").fontSize(12).fillColor(INK).text("Stamp", left + width * 0.27, stampY);

  // The frame around the whole order, as on the form.
  doc.rect(left, boxTop, width, boxBottom - boxTop).lineWidth(1.6).strokeColor("#000000").stroke();
}

/**
 * A TRANSFER (`PRODUCT TRANSFER`) or RE-EXPORT (`LOADING ORDER – Type:
 * Re-export`) as a PDF, laid out like the company's own forms, on its
 * letterhead.
 */
export async function renderB2BOrderPdf(order: B2BOrderDocumentData, company: DocumentCompany): Promise<Buffer> {
  await preloadUploadImages(imageAddressesIn([order, company]));
  return drawB2BOrderPdf(order, company);
}

function drawB2BOrderPdf(order: B2BOrderDocumentData, company: DocumentCompany): Promise<Buffer> {
  /*
   * Top and bottom margins of 0: every position on the page is laid out here,
   * so pdfkit must never decide on its own that text has run off the bottom
   * and start a second page — which is what pushed the footer over before.
   */
  const side = pageMargin();
  const doc = new PDFDocument({ size: "A4", margins: { top: 0, bottom: 0, left: side, right: side } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  letterhead(doc, company);
  footer(doc, company);
  if (order.type === "reExport") renderReExport(doc, order, company);
  else renderTransfer(doc, order, company);
  doc.end();
  return done;
}

/** `TOO-01/30/11/26` → `TOO-01-30-11-26.pdf`: a file name cannot hold a slash. */
export const b2bOrderFileName = (order: { orderNo: string; documentNo: string | null }) =>
  `${(order.documentNo ?? order.orderNo).replaceAll("/", "-")}.pdf`;
