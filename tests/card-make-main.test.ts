import { describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "../prisma/generated/prisma/client.js";
import { CardsRepository } from "../src/modules/cards/cards.repository.js";

const clientId = "e805d56d-893b-4e36-8872-29d567a4bc5e";
const OLD = 10n, NEW = 20n, OTHER = 30n;

/** A client holding main card 10 (row 1), copy 20 as copy 2 (row 2) and copy 30 as copy 3 (row 3). */
function setup({ busy = false, balance = "500", promoted = { cardId: OLD, cardCopyId: NEW as bigint | null, status: true } } = {}) {
  const db = {
    cardCopy: {
      findUnique: vi.fn().mockResolvedValue({ id: 2n, clientId, lastIndex: 2, ...promoted }),
      findMany: vi.fn().mockResolvedValue([
        { id: 1n, cardCopyId: null }, { id: 2n, cardCopyId: NEW }, { id: 3n, cardCopyId: OTHER },
      ]),
      update: vi.fn().mockResolvedValue({}),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        id: 2n, clientId, cardId: NEW, cardCopyId: null, lastIndex: 1, status: true,
        createdAt: new Date(), updatedAt: new Date(), client: { id: clientId, clientCode: "C1", name: "ITEC" },
        card: { id: NEW, balance: new Prisma.Decimal(500) }, copyCard: null,
      }),
    },
    card: {
      findMany: vi.fn().mockResolvedValue([
        { id: OLD, state: busy ? 1 : 0, balance: new Prisma.Decimal(balance), cardTypeId: "type-a", cardNumber: "C-10" },
        { id: NEW, state: 0, balance: new Prisma.Decimal(0), cardTypeId: null, cardNumber: "C-20" },
      ]),
      update: vi.fn().mockResolvedValue({}),
    },
    cardCopyTransaction: { create: vi.fn().mockResolvedValue({}) },
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(db)),
  };
  return { db, repo: new CardsRepository(db as unknown as PrismaClient, "secret") };
}

describe("making a copy the main card", () => {
  it("swaps the rows, moves balance and type, and writes both sides in the history", async () => {
    const { db, repo } = setup();
    await repo.makeMain(2n, "admin");

    expect(db.cardCopy.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId, cardId: OLD } }));
    expect(db.cardCopy.update).toHaveBeenCalledWith({ where: { id: 2n }, data: { cardId: NEW, cardCopyId: null, lastIndex: 1 } });
    expect(db.cardCopy.update).toHaveBeenCalledWith({ where: { id: 1n }, data: { cardId: NEW, cardCopyId: OLD, lastIndex: 2 } });
    expect(db.cardCopy.update).toHaveBeenCalledWith({ where: { id: 3n }, data: { cardId: NEW } });

    expect(db.card.update).toHaveBeenCalledWith({
      where: { id: NEW }, data: { balance: { increment: new Prisma.Decimal(500) }, cardTypeId: "type-a" },
    });
    expect(db.card.update).toHaveBeenCalledWith({ where: { id: OLD }, data: { balance: 0 } });
    expect(db.cardCopyTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ carfdCopyId: 1n, direction: "OUT", type: "TRANSFER" }) });
    expect(db.cardCopyTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ carfdCopyId: 2n, direction: "IN", type: "TRANSFER" }) });
  });

  it("writes no history when there is no balance to move", async () => {
    const { db, repo } = setup({ balance: "0" });
    await repo.makeMain(2n, "admin");
    expect(db.cardCopyTransaction.create).not.toHaveBeenCalled();
  });

  it("refuses while a sale is open on either card", async () => {
    const { db, repo } = setup({ busy: true });
    await expect(repo.makeMain(2n, "admin")).rejects.toMatchObject({ code: "CARD_BUSY" });
    expect(db.cardCopy.update).not.toHaveBeenCalled();
  });

  it("refuses the main card's own row and an inactive copy", async () => {
    await expect(setup({ promoted: { cardId: OLD, cardCopyId: null, status: true } }).repo.makeMain(2n, "admin"))
      .rejects.toMatchObject({ code: "ALREADY_MAIN" });
    await expect(setup({ promoted: { cardId: OLD, cardCopyId: OLD, status: true } }).repo.makeMain(2n, "admin"))
      .rejects.toMatchObject({ code: "ALREADY_MAIN" });
    await expect(setup({ promoted: { cardId: OLD, cardCopyId: NEW, status: false } }).repo.makeMain(2n, "admin"))
      .rejects.toMatchObject({ code: "COPY_INACTIVE" });
  });
});
