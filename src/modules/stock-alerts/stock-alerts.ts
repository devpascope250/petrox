/**
 * Out of System › Set alerts and Stock alerts (old dash?tab=seta, dashio).
 *
 * One minimum per pack (ItemUnit.minStock, old tbl_item_assign.iMin), in the
 * measure stock is held in. The dashboard shows each place — central and every
 * site that has held LubBay stock — with its packs below the minimum: critical
 * at half the minimum or less, a warning below it.
 */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../../prisma/generated/prisma/client.js";
import { isSiteBound, type AuthUser } from "../../shared/auth/context-user.js";
import { success } from "../../shared/http/index.js";
import { parseInput, uuidSchema } from "../../shared/validation/index.js";
import { NotFoundError } from "../../utils/errors.js";
import { totalsAt } from "../lubbay/lubbay-place-stock.js";

const round = (n: number) => Math.round(n * 100) / 100;

export const levelsQuerySchema = z.object({ classId: uuidSchema, itemId: uuidSchema.optional() });
export const levelsBodySchema = z.object({
  levels: z.array(z.object({
    itemUnitId: uuidSchema,
    minStock: z.coerce.number().min(0, "A minimum cannot be negative").max(1e12).nullable(),
  })).min(1).max(2000),
});
/** `central`, or a site's id. */
export const placeParamsSchema = z.object({ place: z.union([z.literal("central"), uuidSchema]) });

export type AlertLevel = "critical" | "warning";
/** Below the minimum: critical at half of it or less. */
export function alertLevel(stock: number, min: number): AlertLevel | null {
  if (!(min > 0) || stock >= min) return null;
  return stock <= min / 2 ? "critical" : "warning";
}

export class StockAlerts {
  constructor(private db: PrismaClient) {}

  /** Classes and their items, to choose from. */
  async options() {
    const classes = await this.db.item.findMany({ where: { parentId: null, isService: false }, orderBy: { name: "asc" }, select: { id: true, name: true } });
    const items = await this.db.item.findMany({ where: { parentId: { in: classes.map((c) => c.id) } }, orderBy: { name: "asc" }, select: { id: true, name: true, parentId: true } });
    return { classes, items };
  }

  /** The packs under a class (or one of its items) with their minimum. */
  async levels(query: z.infer<typeof levelsQuerySchema>) {
    const tops = query.itemId ? [query.itemId] : (await this.db.item.findMany({ where: { parentId: query.classId }, select: { id: true } })).map((i) => i.id);
    const below = await this.db.item.findMany({ where: { parentId: { in: tops } }, select: { id: true } });
    const itemIds = [...tops, ...below.map((i) => i.id)];
    const packs = await this.db.itemUnit.findMany({
      where: { itemId: { in: itemIds } },
      select: {
        id: true, factorialValue: true, status: true, minStock: true, unit: { select: { code: true } },
        item: { select: { name: true, itemCode: true, itemClass: { select: { name: true, itemClass: { select: { name: true } } } } } },
      },
    });
    return packs
      .map((p) => ({
        id: p.id, item: p.item.name, itemCode: p.item.itemCode, parent: p.item.itemClass?.name ?? null, unit: p.unit.code, factor: p.factorialValue,
        status: p.status, minStock: p.minStock === null ? null : Number(p.minStock),
      }))
      .sort((a, b) => (a.parent ?? "").localeCompare(b.parent ?? "") || a.item.localeCompare(b.item) || a.factor - b.factor);
  }

  async setLevels(body: z.infer<typeof levelsBodySchema>) {
    const ids = [...new Set(body.levels.map((l) => l.itemUnitId))];
    const found = await this.db.itemUnit.count({ where: { id: { in: ids } } });
    if (found !== ids.length) throw new NotFoundError("Pack");
    await this.db.$transaction(body.levels.map((l) =>
      this.db.itemUnit.update({ where: { id: l.itemUnitId }, data: { minStock: l.minStock === null || l.minStock === 0 ? null : new Prisma.Decimal(l.minStock) } })));
    return { saved: body.levels.length };
  }

  private async places(actor: AuthUser) {
    const own = isSiteBound(actor) ? actor.siteId ?? "none" : null;
    const holding = await this.db.lubBaySiteStock.findMany({ distinct: ["siteId"], select: { siteId: true } });
    const sites = await this.db.tblSite.findMany({
      where: { id: { in: holding.map((h) => h.siteId) }, ...(own ? { id: own } : {}) },
      orderBy: { name: "asc" }, select: { id: true, name: true, address: true, phone: true, status: true },
    });
    return [...(own ? [] : [{ id: "central", name: "CENTRAL STOCK", address: null, phone: null, status: "active" as const }]), ...sites];
  }

  /** What one place holds of each pack with a minimum, and how far below it is. */
  private async below(siteId: string | null) {
    const packs = await this.db.itemUnit.findMany({
      where: { minStock: { gt: 0 } },
      select: { id: true, minStock: true, unit: { select: { code: true } }, item: { select: { name: true, itemClass: { select: { name: true, itemClass: { select: { name: true } } } } } } },
    });
    const totals = await totalsAt(this.db, { siteId }, packs.map((p) => p.id));
    return packs.flatMap((p) => {
      const stock = Number(totals.get(p.id) ?? 0), min = Number(p.minStock);
      const level = alertLevel(stock, min);
      if (!level) return [];
      return [{
        itemUnitId: p.id, item: p.item.name, parent: p.item.itemClass?.name ?? null, class: p.item.itemClass?.itemClass?.name ?? p.item.itemClass?.name ?? null, unit: p.unit.code,
        stock: round(stock), minStock: min, shortage: round(min - stock), percent: round((stock / min) * 100), level,
      }];
    }).sort((a, b) => a.percent - b.percent || a.item.localeCompare(b.item));
  }

  /** Every place with what is low there. */
  async dashboard(actor: AuthUser) {
    const out = [];
    for (const place of await this.places(actor)) {
      const rows = await this.below(place.id === "central" ? null : place.id);
      if (!rows.length) continue;
      const critical = rows.filter((r) => r.level === "critical").length;
      out.push({ ...place, critical, warning: rows.length - critical, total: rows.length });
    }
    return out;
  }

  async place(place: string, actor: AuthUser) {
    const found = (await this.places(actor)).find((p) => p.id === place);
    if (!found) throw new NotFoundError("Place");
    return { place: found, rows: await this.below(place === "central" ? null : place) };
  }
}

/** `/api/v1/stock-alerts` — Set alerts (MIN_STOCK, `min.stock`) and Stock alerts (STOCK_ALERTS, `stock.alerts`). */
export const stockAlertRoutes: FastifyPluginAsync = async (app) => {
  const alerts = new StockAlerts(app.prisma);
  const setRead = app.authorize("min.stock.read", "min.stock.edit", "min.stock.manage");
  const setEdit = app.authorize("min.stock.edit", "min.stock.create", "min.stock.manage");
  const read = app.authorize("stock.alerts.read", "stock.alerts.manage", "min.stock.read", "min.stock.manage");

  app.get("/options", { preHandler: [app.authenticate, setRead] }, async () => success(await alerts.options()));
  app.get("/levels", { preHandler: [app.authenticate, setRead] }, async (request) => success(await alerts.levels(parseInput(levelsQuerySchema, request.query))));
  app.put("/levels", { preHandler: [app.authenticate, setEdit] }, async (request) => success(await alerts.setLevels(parseInput(levelsBodySchema, request.body))));
  app.get("/", { preHandler: [app.authenticate, read] }, async (request) => success(await alerts.dashboard(request.contextUser!)));
  app.get("/:place", { preHandler: [app.authenticate, read] }, async (request) =>
    success(await alerts.place(parseInput(placeParamsSchema, request.params).place, request.contextUser!)));
};
