import type { Prisma } from "../../../prisma/generated/prisma/client.js";

/**
 * What a central stock movement actually was. The ledger keeps four types
 * (received, saleOut, reconciliation in/out), which is what the balance needs;
 * but a receipt can be an import, a gain, a transfer in, a borrow or a loan
 * coming back, and a draw can be a stock-out to a site or a B2B transfer, a
 * re-export, a loan or a repayment. This reads that from the receipt's kind
 * and the draw behind the movement, so lists say what was done.
 */
export const movementContextSelect = {
  centralStock: { select: { receiptType: true, supplier: { select: { name: true } } } },
  draw: {
    select: {
      orderType: true,
      site: { select: { name: true } },
      b2bOrderLine: { select: { order: { select: { type: true, orderNo: true, client: { select: { name: true } }, supplier: { select: { name: true } } } } } },
    },
  },
} satisfies Prisma.StockTransactionSelect;

type Context = Prisma.StockTransactionGetPayload<{ select: typeof movementContextSelect }>;

export type MovementAction =
  | "imported" | "received" | "gain" | "transferIn" | "borrowed" | "loanRecovered"
  | "stockOut" | "transferOut" | "reExported" | "lent" | "loanRepaid" | "soldOut"
  | "reconciledIn" | "reconciledOut";

const LABEL: Record<MovementAction, string> = {
  imported: "Received (import)", received: "Received", gain: "Gain", transferIn: "Transferred in", borrowed: "Borrowed",
  loanRecovered: "Loan recovered", stockOut: "Stock out", transferOut: "Transferred out", reExported: "Re-exported",
  lent: "Lent", loanRepaid: "Loan repaid", soldOut: "Sold out", reconciledIn: "Reconciled in", reconciledOut: "Reconciled out",
};

const IN: Record<string, MovementAction> = { import: "imported", gain: "gain", transfer: "transferIn", borrow: "borrowed", recovery: "loanRecovered" };
const OUT: Record<string, MovementAction> = { transfer: "transferOut", reExport: "reExported", lend: "lent", repay: "loanRepaid" };

export function movementAction(type: string, ctx: Partial<Context>) {
  let action: MovementAction;
  let detail: string | null = null;
  if (type === "received") {
    action = IN[ctx.centralStock?.receiptType ?? ""] ?? "received";
    detail = ctx.centralStock?.supplier?.name ?? null;
  } else if (type === "saleOut") {
    const order = ctx.draw?.b2bOrderLine?.order;
    if (order) {
      action = OUT[order.type] ?? "soldOut";
      detail = [order.orderNo, order.client?.name ?? order.supplier?.name].filter(Boolean).join(" · ");
    } else if (ctx.draw) {
      action = "stockOut";
      detail = ctx.draw.site?.name ?? null;
    } else action = "soldOut";
  } else action = type === "reconcilliationIn" ? "reconciledIn" : "reconciledOut";
  return { action, actionLabel: LABEL[action], actionDetail: detail || null };
}
