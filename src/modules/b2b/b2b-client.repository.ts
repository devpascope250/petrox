import { sortedBy } from "../../shared/pagination/sorting.js";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { paginationArgs } from "../../shared/pagination/index.js";
import { ConflictError, NotFoundError } from "../../utils/errors.js";
import type { B2BClientInput, B2BClientListQuery } from "./b2b.schema.js";

const clientSelect = {
  id: true, name: true, tinNumber: true, location: true, address: true, phone: true,
  status: true, createdAt: true, updatedAt: true,
} satisfies Prisma.B2BClientSelect;

export class B2BClientRepository {
  constructor(public db: PrismaClient) {}

  list(query: B2BClientListQuery) {
    const search = query.search;
    const where: Prisma.B2BClientWhereInput = {
      ...(query.status && { status: query.status }),
      ...(search && { OR: [
        { name: { contains: search } }, { tinNumber: { contains: search } },
        { location: { contains: search } }, { phone: { contains: search } },
      ] }),
    };
    return this.db.$transaction([
      this.db.b2BClient.findMany({
        ...paginationArgs(query), where, select: clientSelect,
        orderBy: sortedBy("B2BClient", query, [{ name: "asc" }, { id: "asc" }]),
      }),
      this.db.b2BClient.count({ where }),
    ]);
  }

  async find(id: string) {
    const client = await this.db.b2BClient.findUnique({ where: { id }, select: clientSelect });
    if (!client) throw new NotFoundError("B2B client");
    return client;
  }

  create(input: B2BClientInput) {
    return this.unique(input.tinNumber, () =>
      this.db.b2BClient.create({ data: this.data(input), select: clientSelect }));
  }

  async update(id: string, input: B2BClientInput) {
    await this.find(id);
    return this.unique(input.tinNumber, () =>
      this.db.b2BClient.update({ where: { id }, data: this.data(input), select: clientSelect }));
  }

  /** Retired rather than deleted: its quotations and orders still name it. */
  async toggleStatus(id: string) {
    const client = await this.find(id);
    return this.db.b2BClient.update({
      where: { id }, select: clientSelect,
      data: { status: client.status === "active" ? "inactive" : "active" },
    });
  }

  private data(input: B2BClientInput) {
    return {
      name: input.name, tinNumber: input.tinNumber, location: input.location,
      address: input.address ?? null, phone: input.phone ?? null,
    };
  }

  /** The TIN's unique index, answered as a sentence rather than a 500. */
  private async unique<T>(tinNumber: string, write: () => Promise<T>) {
    try {
      return await write();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictError("TIN_TAKEN", `A B2B client with TIN ${tinNumber} already exists`);
      }
      throw error;
    }
  }
}
