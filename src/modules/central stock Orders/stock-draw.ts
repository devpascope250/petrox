import { BusinessError } from "../../utils/errors.js";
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
    select: { id: true, quantityAt20C: true, status: true,
      transactions: { select: { quantity: true, type: true } }, stockClearances: {
      orderBy: { createdAt: "asc" }, select: { id: true, status: true, quantity: true,
        centralStockOrders: { select: { quantity: true } } } } },
  });
  let requested = input.quantity;
  const allocations: Array<{ centralStockId: string; clearanceId: string; quantity: number }> = [];

  for (const stock of stocks) {
    if (requested <= 0) break;
    let physicalAvailable = stock.transactions.reduce((balance, transaction) => {
      const quantity = Number(transaction.quantity);
      return transaction.type === "received" || transaction.type === "reconcilliationIn"
        ? balance + quantity : balance - quantity;
    }, 0);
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
      const allocated = stock.stockClearances.reduce((sum, row) => sum + Number(row.quantity), 0);
      const clearedRemaining = stock.stockClearances
        .filter((row) => row.status === "cleared")
        .reduce((balance, row) => balance + Number(row.quantity)
          - row.centralStockOrders.reduce((sold, order) => sold + Number(order.quantity), 0), 0);
      const available = Math.max(0, Math.min(
        Number(stock.quantityAt20C) - allocated,
        physicalAvailable - Math.max(0, clearedRemaining),
      ));
      const quantity = Math.min(available, requested);
      if (quantity > 0) {
        const clearance = await tx.stockClearance.create({ data: {
          centralStockId: stock.id, quantity, status: "uncleared" } });
        allocations.push({ centralStockId: stock.id, clearanceId: clearance.id, quantity });
      }
      requested -= quantity;
    }
  }
  if (requested > 0) {
    const kind = input.orderType === "internal" ? "cleared" : "uncleared";
    throw new BusinessError("400", `Only ${input.quantity - requested} ${kind} stock is available`);
  }

  const orders = [];
  for (const allocation of allocations) {
    const order = await tx.centralStockOrder.create({ data: {
      ...allocation, orderType: input.orderType, siteId: input.siteId,
      unitPrice: input.unitPrice, totalPrice: allocation.quantity * input.unitPrice,
      createdBy: input.createdBy, approvedBy: input.approvedBy, status: input.status,
      ...(input.status === "approved" && input.approvedBy ? { approvedAt: new Date() } : {}),
      b2bOrderLineId: input.b2bOrderLineId ?? null } });
    // `drawId` is what makes this movement findable later. Without it the
    // only handle was `centralStockId` + `type`, which matches every other
    // withdrawal from the same batch.
    await tx.stockTransaction.create({ data: { centralStockId: allocation.centralStockId,
      quantity: allocation.quantity, type: "saleOut", drawId: order.id,
      createdBy: input.createdBy } });
    // A batch drawn down to nothing is closed here rather than left
    // offering itself to the next allocation. Per allocation, because one
    // request may empty several batches.
    await settleStockStatus(tx, allocation.centralStockId);
    // Where the trail starts, so the history reads from the request down.
    await tx.centralStockOrderEvent.create({ data: {
      orderId: order.id, action: "requested",
      toQuantity: allocation.quantity, actedBy: input.createdBy } });
    orders.push(order);
  }
  return orders;
}
