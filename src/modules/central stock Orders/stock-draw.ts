import { backdatedAt, stamped } from "../../shared/dates/backdate.js";
import { BusinessError, NotFoundError } from "../../utils/errors.js";
import { settleStockStatus } from "../central-stock/stock-status.js";
import type { CreateCentralStockOrderSchema } from "./order.schema.js";
import type { Prisma } from "../../../prisma/generated/prisma/client.js";

export type DrawInput = Omit<CreateCentralStockOrderSchema, "orderType"> & {
  orderType: "internal" | "b2b";
  /** The B2B order line this draw serves, when it serves one. */
  b2bOrderLineId?: string;
};

/**
 * Draws an item's stock, oldest batch first, and records each draw.
 *
 * An `internal` draw takes **cleared** litres, from the clearances already
 * paid. A `b2b` draw takes **uncleared** litres — fuel sold in bond, whose
 * duties are the buyer's — and opens an uncleared clearance for what it took.
 * One request may span several batches, so it may produce several draws.
 *
 * Takes the caller's transaction: the stockout page draws on its own, and a
 * B2B order draws as it is approved, inside the same transaction that marks it
 * approved. Run it serialisable, or two draws can both see the same litres.
 */
export async function drawStock(tx: Prisma.TransactionClient, input: DrawInput) {
  const stocks = await tx.centralStock.findMany({
    where: { itemId: input.itemId, status: "inStock" }, orderBy: { createdAt: "asc" },
    select: batchSelect,
  });
  let requested = input.quantity;
  const allocations: Array<{ centralStockId: string; clearanceId: string; quantity: number }> = [];

  for (const stock of stocks) {
    if (requested <= 0) break;
    let physicalAvailable = physicalBalance(stock);
    if (input.orderType === "internal") {
      for (const clearance of stock.stockClearances.filter((row) => row.status === "cleared")) {
        if (requested <= 0) break;
        const sold = clearance.centralStockOrders.reduce((sum, order) => sum + Number(order.quantity), 0);
        const available = Math.max(0, Number(clearance.quantity) - sold);
        const quantity = Math.min(available, requested, Math.max(0, physicalAvailable));
        if (quantity > 0) allocations.push({ centralStockId: stock.id, clearanceId: clearance.id, quantity });
        requested -= quantity;
        physicalAvailable -= quantity;
      }
    } else {
      const available = unclearedAvailable(stock);
      const quantity = Math.min(available, requested);
      if (quantity > 0) {
        const clearance = await tx.stockClearance.create({ data: {
          centralStockId: stock.id, quantity, status: "uncleared", ...stamped(backdatedAt(input.createdAt)) } });
        allocations.push({ centralStockId: stock.id, clearanceId: clearance.id, quantity });
      }
      requested -= quantity;
    }
  }
  if (requested > 0) {
    const kind = input.orderType === "internal" ? "cleared" : "uncleared";
    throw new BusinessError("400", `Only ${input.quantity - requested} ${kind} stock is available`);
  }

  return recordDraws(tx, allocations, input);
}

const batchSelect = {
  id: true, itemId: true, quantityAt20C: true, status: true,
  transactions: { select: { quantity: true, type: true } },
  stockClearances: {
    orderBy: { createdAt: "asc" },
    select: { id: true, status: true, quantity: true, centralStockOrders: { select: { quantity: true } } },
  },
} satisfies Prisma.CentralStockSelect;

type Batch = Prisma.CentralStockGetPayload<{ select: typeof batchSelect }>;

/** What the movements say is physically in the batch. */
function physicalBalance(stock: Pick<Batch, "transactions">) {
  return stock.transactions.reduce((balance, transaction) => {
    const quantity = Number(transaction.quantity);
    return transaction.type === "received" || transaction.type === "reconcilliationIn"
      ? balance + quantity : balance - quantity;
  }, 0);
}

/**
 * What a batch can still give **in bond** (uncleared): what no clearance has
 * claimed yet, and never more than is physically there once the cleared litres
 * still waiting to be sold are set aside.
 *
 * The one figure a B2B draw is held to — the automatic draw, the balances the
 * approver picks from, and the approver's own picks all read it here.
 */
export function unclearedAvailable(stock: Batch) {
  const allocated = stock.stockClearances.reduce((sum, row) => sum + Number(row.quantity), 0);
  const clearedRemaining = stock.stockClearances
    .filter((row) => row.status === "cleared")
    .reduce((balance, row) => balance + Number(row.quantity)
      - row.centralStockOrders.reduce((sold, order) => sold + Number(order.quantity), 0), 0);
  return Math.max(0, Math.min(
    Number(stock.quantityAt20C) - allocated,
    physicalBalance(stock) - Math.max(0, clearedRemaining),
  ));
}

/** Which pool of a receipt a pick takes from. */
export type ClearanceKind = "cleared" | "uncleared";

/**
 * What a batch can still give **cleared**: what its paid clearances have not
 * yet sold, never more than is physically there. The same pool an internal
 * stockout draws from.
 */
export function clearedAvailable(stock: Batch) {
  const clearedRemaining = stock.stockClearances
    .filter((row) => row.status === "cleared")
    .reduce((balance, row) => balance + Math.max(0, Number(row.quantity)
      - row.centralStockOrders.reduce((sold, order) => sold + Number(order.quantity), 0)), 0);
  return Math.max(0, Math.min(clearedRemaining, physicalBalance(stock)));
}

const available = (stock: Batch, kind: ClearanceKind) =>
  round2(kind === "cleared" ? clearedAvailable(stock) : unclearedAvailable(stock));

/**
 * The receipts of an item with a balance, oldest first, **one entry per
 * receipt and pool**: a receipt holding both cleared and uncleared litres
 * appears twice, because they are different fuel to sell — and a RE-EXPORT may
 * only ever take the uncleared. Only the pools in `kinds` are listed.
 */
export async function receiptBalances(
  tx: Prisma.TransactionClient, itemId: string, kinds: readonly ClearanceKind[],
) {
  const stocks = await tx.centralStock.findMany({
    where: { itemId, status: "inStock" }, orderBy: { createdAt: "asc" },
    select: {
      ...batchSelect, receiptNumber: true, offloadingDate: true, receiptType: true, createdAt: true,
      deport: { select: { id: true, name: true } },
    },
  });
  return stocks.flatMap((stock) => kinds
    .map((clearance) => ({
      centralStockId: stock.id,
      receiptNumber: stock.receiptNumber,
      receiptType: stock.receiptType,
      offloadingDate: stock.offloadingDate,
      createdAt: stock.createdAt,
      deport: stock.deport,
      clearance,
      available: available(stock, clearance),
    }))
    .filter((row) => row.available > 0));
}

/**
 * Draws a B2B line from the receipts the approver chose.
 *
 * Each pick names a receipt **and its pool**, and is held to that pool's own
 * balance, read inside the caller's (serialisable) transaction. An uncleared
 * pick opens an uncleared clearance for what it takes, as a B2B sale always
 * has; a cleared pick draws against the receipt's paid clearances, oldest
 * first, as an internal stockout does. The same receipt and pool named twice is
 * one pick written twice and is refused.
 */
export async function drawFromChosenBatches(
  tx: Prisma.TransactionClient,
  input: Omit<DrawInput, "orderType" | "quantity"> & {
    picks: Array<{ centralStockId: string; clearance: ClearanceKind; quantity: number }>;
  },
) {
  const keys = input.picks.map((pick) => `${pick.centralStockId}:${pick.clearance}`);
  if (new Set(keys).size !== keys.length) {
    throw new BusinessError("STOCK_PICKED_TWICE", "Name each receipt once per product");
  }
  const allocations: Array<{ centralStockId: string; clearanceId: string; quantity: number }> = [];
  for (const pick of input.picks) {
    const stock = await tx.centralStock.findUnique({
      where: { id: pick.centralStockId }, select: { ...batchSelect, receiptNumber: true },
    });
    if (!stock) throw new NotFoundError("Central stock receipt");
    const name = stock.receiptNumber ?? "This receipt";
    if (stock.itemId !== input.itemId) {
      throw new BusinessError("STOCK_WRONG_ITEM", `${name} holds a different product`);
    }
    const balance = available(stock, pick.clearance);
    if (pick.quantity > balance) {
      throw new BusinessError("STOCK_SHORT",
        `${name} has ${balance.toLocaleString()} L ${pick.clearance}; ${pick.quantity.toLocaleString()} L was picked`);
    }
    if (pick.clearance === "uncleared") {
      const clearance = await tx.stockClearance.create({ data: {
        centralStockId: stock.id, quantity: pick.quantity, status: "uncleared", ...stamped(backdatedAt(input.createdAt)) } });
      allocations.push({ centralStockId: stock.id, clearanceId: clearance.id, quantity: pick.quantity });
      continue;
    }
    // Cleared: spread over the paid clearances that still have litres.
    let needed = pick.quantity;
    for (const clearance of stock.stockClearances.filter((row) => row.status === "cleared")) {
      if (needed <= 0) break;
      const sold = clearance.centralStockOrders.reduce((sum, order) => sum + Number(order.quantity), 0);
      const quantity = round2(Math.min(Math.max(0, Number(clearance.quantity) - sold), needed));
      if (quantity <= 0) continue;
      allocations.push({ centralStockId: stock.id, clearanceId: clearance.id, quantity });
      needed = round2(needed - quantity);
    }
  }
  return recordDraws(tx, allocations, { ...input, orderType: "b2b" });
}

/** Writes each allocation as a draw, with its movement and the start of its trail. */
async function recordDraws(
  tx: Prisma.TransactionClient,
  allocations: Array<{ centralStockId: string; clearanceId: string; quantity: number }>,
  input: Omit<DrawInput, "quantity" | "itemId">,
) {
  const at = backdatedAt(input.createdAt);
  const orders = [];
  for (const allocation of allocations) {
    const order = await tx.centralStockOrder.create({ data: {
      ...stamped(at),
      ...allocation, orderType: input.orderType, siteId: input.siteId,
      unitPrice: input.unitPrice, totalPrice: allocation.quantity * input.unitPrice,
      createdBy: input.createdBy, approvedBy: input.approvedBy, status: input.status,
      ...(input.status === "approved" && input.approvedBy ? { approvedAt: at ?? new Date() } : {}),
      b2bOrderLineId: input.b2bOrderLineId ?? null } });
    // `drawId` is what makes this movement findable later. Without it the
    // only handle was `centralStockId` + `type`, which matches every other
    // withdrawal from the same batch.
    await tx.stockTransaction.create({ data: { centralStockId: allocation.centralStockId,
      quantity: allocation.quantity, type: "saleOut", drawId: order.id,
      createdBy: input.createdBy, ...stamped(at) } });
    // A batch drawn down to nothing is closed here rather than left
    // offering itself to the next allocation. Per allocation, because one
    // request may empty several batches.
    await settleStockStatus(tx, allocation.centralStockId);
    // Where the trail starts, so the history reads from the request down.
    await tx.centralStockOrderEvent.create({ data: {
      orderId: order.id, action: "requested",
      toQuantity: allocation.quantity, actedBy: input.createdBy, ...stamped(at) } });
    orders.push(order);
  }
  return orders;
}

const round2 = (value: number) => Math.round(value * 100) / 100;
