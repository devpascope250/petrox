/**
 * TEMPORARY — the item-mapping page for the old-system migration. Delete this
 * folder (and its line in app.ts, and the frontend page) once the switch is done.
 *
 * Each old pack (tbl_item_assign) is pointed at the new item unit it is, by a
 * person, and saved straight into scripts/legacy/matches/items.csv — the file
 * the `items` step follows. Only for a super admin, and only where the old
 * database is loaded beside the new one (LEGACY_DB).
 *
 *   GET  /legacy-items             old packs, with what each is mapped to
 *   GET  /legacy-items/units       new item units to choose from (?oldId= adds the suggested factor)
 *   GET  /legacy-items/parents     where a new product can be created
 *   GET  /legacy-items/unit-codes  units a new product can be counted in
 *   PUT  /legacy-items/:oldId      { action: match|create|skip, itemUnitId?, parentId?, unitCode?, factor? }
 */
import { sortRowsBy } from "../../shared/pagination/sorting.js";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { success } from "../../shared/http/index.js";
import { parseInput } from "../../shared/validation/index.js";
import { BusinessError, forbidden, NotFoundError } from "../../utils/errors.js";
import { LEGACY_DB, normalizeName, type Tx } from "../../../scripts/legacy/context.js";
import {
  contentOf, LUBRICANT_CLASS, oldPacks, readItems, suggestItems, writeItems, type OldPack, type Row,
} from "../../../scripts/legacy/steps/items.js";

const CLASS_NAMES: Record<number, string> = { 1: "Fuel", 2: "Lubricants", 3: "Spares & services", 4: "Gas" };

const listQuery = z.object({
  search: z.string().trim().optional(),
  filter: z.enum(["all", "carried", "todo", "checked", "skip"]).default("carried"),
  classId: z.coerce.number().int().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  sortBy: z.string().max(80).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
});
const unitsQuery = z.object({ search: z.string().trim().optional(), oldId: z.string().optional() });
const saveBody = z.object({
  action: z.enum(["match", "create", "skip"]),
  itemUnitId: z.string().optional(),
  parentId: z.string().optional(),
  unitCode: z.string().trim().optional(),
  factor: z.coerce.number().positive().optional(),
});

const round = (n: number) => String(Math.round(n * 1e6) / 1e6);

/** How many of the new unit one old quantity is. Old lubricants are counted in litres (kg for greases); the rest in pieces of the old pack. */
function suggestedFactor(classId: number | null, unitCode: string, factorialValue: number, baseCode: string | null) {
  if (classId === LUBRICANT_CLASS) {
    const own = contentOf(unitCode);
    const base = baseCode ? contentOf(baseCode) : null;
    const amount = own?.amount ?? (base ? base.amount * factorialValue : null);
    if (amount) return Number(round(1 / amount));
  }
  return Number(round(1 / factorialValue));
}

const routes: FastifyPluginAsync = async (app) => {
  const prisma = app.prisma as unknown as Tx;
  const superAdmin = async (request: FastifyRequest) => {
    if (request.contextUser?.position !== "superAdmin") throw forbidden("Only a super admin maps old items");
  };
  const guard = { preHandler: [app.authenticate, superAdmin] };

  // The old packs change only when a new old dump is loaded: read once a minute at most.
  let cache: { at: number; packs: Map<string, OldPack> } | null = null;
  const packs = async () => {
    if (!cache || Date.now() - cache.at > 60_000) {
      cache = { at: Date.now(), packs: new Map((await oldPacks(prisma)).map((p) => [String(p.assign_id), p])) };
    }
    return cache.packs;
  };
  const rows = async () => {
    let r = readItems();
    if (!r) { r = await suggestItems(prisma); writeItems(r); }
    return r;
  };

  /** The new catalogue as production has it: products the migration made are left out (their ids change on every re-run). */
  const catalogue = async () => {
    const made = new Set((await prisma.$queryRawUnsafe<{ new_id: string }[]>(
      `SELECT new_id FROM \`${LEGACY_DB}\`.legacy_id_map WHERE new_table = 'Item'`).catch(() => [])).map((r) => r.new_id));
    const items = await prisma.item.findMany({ select: { id: true, name: true, parentId: true, status: true, baseUnit: { select: { code: true } } } });
    const byId = new Map(items.map((i) => [i.id, i]));
    const pathOf = (id: string | null) => {
      const names: string[] = [];
      for (let cur = id ? byId.get(id) : undefined; cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) names.unshift(cur.name);
      return names.join(" › ");
    };
    const hasChildren = new Set(items.map((i) => i.parentId).filter(Boolean) as string[]);
    return { made, items, byId, pathOf, hasChildren };
  };

  app.get("/", guard, async (request) => {
    const q = parseInput(listQuery, request.query);
    const [all, old] = await Promise.all([rows(), packs()]);
    // Old duplicates: the same product name and pack under different ids.
    const sameName = new Map<string, string[]>();
    for (const r of all) {
      const key = normalizeName(r.old_name);
      if (key) sameName.set(key, [...(sameName.get(key) ?? []), r.old_id]);
    }
    const needle = q.search ? normalizeName(q.search) : "";
    const filtered = all.filter((r) => {
      const p = old.get(r.old_id);
      if (q.classId && p?.class_id !== q.classId) return false;
      if (q.filter === "carried" && r.action === "skip") return false;
      if (q.filter === "skip" && r.action !== "skip") return false;
      if (q.filter === "todo" && (r.action === "skip" || r.checked)) return false;
      if (q.filter === "checked" && !r.checked) return false;
      if (needle && !normalizeName(`${r.old_id} ${r.old_name} ${r.old_group} ${r.new_item_name}`).includes(needle)) return false;
      return true;
    });
    sortRowsBy(filtered, q);
    const page = filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
    const { byId, pathOf } = await catalogue();
    const unitRows = await prisma.itemUnit.findMany({
      where: { itemId: { in: [...new Set(page.map((r) => r.new_item_id).filter(Boolean))] } },
      select: { id: true, itemId: true, factorialValue: true, unit: { select: { code: true } } },
    });
    const data = page.map((r: Row) => {
      const p = old.get(r.old_id);
      const unit = unitRows.find((u) => u.itemId === r.new_item_id && u.unit.code.toUpperCase() === r.unit_code.toUpperCase());
      const factor = r.factor ? Number(r.factor) : null;
      const stock = r.stock ? Number(r.stock) : 0;
      return {
        oldId: r.old_id, oldProduct: r.old_product, name: r.old_name, group: r.old_group, pack: r.old_pack,
        classId: p?.class_id ?? null, className: CLASS_NAMES[p?.class_id ?? 0] ?? "",
        stock, moved: Number(p?.moved ?? 0), lastPrice: r.last_price ? Number(r.last_price) : null,
        duplicates: (sameName.get(normalizeName(r.old_name)) ?? []).filter((id) => id !== r.old_id),
        action: r.action, factor, note: r.note, checked: r.checked,
        match: r.action === "match" && r.new_item_id ? {
          itemId: r.new_item_id, itemUnitId: unit?.id ?? null, name: byId.get(r.new_item_id)?.name ?? r.new_item_name,
          path: pathOf(byId.get(r.new_item_id)?.parentId ?? null), unitCode: r.unit_code, factorialValue: unit?.factorialValue ?? null,
          missingUnit: !unit,
        } : null,
        create: r.action === "create" ? { parentId: r.parent_id, parentPath: r.parent_id ? pathOf(r.parent_id) : r.parent_name, unitCode: r.unit_code } : null,
        newStock: factor ? Math.round(stock * factor * 1000) / 1000 : null,
      };
    });
    const counts = {
      all: all.length, carried: all.filter((r) => r.action !== "skip").length,
      checked: all.filter((r) => r.checked).length, todo: all.filter((r) => r.action !== "skip" && !r.checked).length,
    };
    return success({ data, counts, pagination: { page: q.page, pageSize: q.pageSize, total: filtered.length, totalPages: Math.ceil(filtered.length / q.pageSize) } });
  });

  app.get("/units", guard, async (request) => {
    const q = parseInput(unitsQuery, request.query);
    const { made, byId, pathOf } = await catalogue();
    const old = q.oldId ? (await packs()).get(q.oldId) : undefined;
    const words = normalizeName(q.search ?? "").split(" ").filter(Boolean);
    const units = await prisma.itemUnit.findMany({
      select: { id: true, itemId: true, factorialValue: true, status: true, unit: { select: { code: true } } },
    });
    const list = units
      .filter((u) => !made.has(u.itemId) && byId.has(u.itemId))
      .map((u) => {
        const item = byId.get(u.itemId)!;
        const path = pathOf(item.parentId);
        return { u, item, path, text: normalizeName(`${item.name} ${u.unit.code} ${path}`) };
      })
      .filter((x) => words.every((w) => x.text.includes(w)))
      .sort((a, b) => a.item.name.localeCompare(b.item.name) || a.u.factorialValue - b.u.factorialValue)
      .map(({ u, item, path }) => ({
        id: u.id, itemId: u.itemId, itemName: item.name, path, unitCode: u.unit.code, factorialValue: u.factorialValue,
        baseCode: item.baseUnit?.code ?? null, active: u.status === "active" && item.status === "active",
        suggestedFactor: suggestedFactor(old?.class_id ?? null, u.unit.code, u.factorialValue, item.baseUnit?.code ?? null),
      }));
    return success(list);
  });

  app.get("/parents", guard, async (request) => {
    const q = parseInput(unitsQuery, request.query);
    const { made, items, pathOf, hasChildren } = await catalogue();
    const words = normalizeName(q.search ?? "").split(" ").filter(Boolean);
    return success(items
      .filter((i) => !made.has(i.id) && (hasChildren.has(i.id) || !i.parentId))
      .map((i) => ({ id: i.id, path: pathOf(i.id) }))
      .filter((i) => words.every((w) => normalizeName(i.path).includes(w)))
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, 60));
  });

  app.get("/unit-codes", guard, async () =>
    success(await prisma.unit.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: "asc" } })));

  app.put("/:oldId", guard, async (request) => {
    const { oldId } = parseInput(z.object({ oldId: z.string().regex(/^\d+$/) }), request.params);
    const body = parseInput(saveBody, request.body);
    const all = await rows();
    const row = all.find((r) => r.old_id === oldId);
    if (!row) throw new NotFoundError("Old item");
    const old = (await packs()).get(oldId);
    const who = await prisma.user.findUnique({ where: { id: request.contextUser!.userId }, select: { firstName: true, lastName: true } }).catch(() => null);
    const stamp = `${new Date().toISOString().slice(0, 16).replace("T", " ")} ${who ? `${who.firstName} ${who.lastName}` : "web"}`;

    if (body.action === "skip") {
      Object.assign(row, { action: "skip", new_item_id: "", new_item_name: "", unit_code: "", factor: "", parent_id: "", parent_name: "", note: "skipped on the mapping page" });
    } else if (body.action === "match") {
      if (!body.itemUnitId) throw new BusinessError("ITEM_UNIT_REQUIRED", "Choose the new item unit");
      const unit = await prisma.itemUnit.findUnique({
        where: { id: body.itemUnitId },
        select: { itemId: true, factorialValue: true, unit: { select: { code: true } }, item: { select: { name: true, baseUnit: { select: { code: true } } } } },
      });
      if (!unit) throw new NotFoundError("Item unit");
      const factor = body.factor ?? suggestedFactor(old?.class_id ?? null, unit.unit.code, unit.factorialValue, unit.item.baseUnit?.code ?? null);
      Object.assign(row, {
        action: "match", new_item_id: unit.itemId, new_item_name: unit.item.name, unit_code: unit.unit.code, factor: round(factor),
        parent_id: "", parent_name: "", note: "",
      });
    } else {
      if (!body.parentId || !body.unitCode) throw new BusinessError("PARENT_REQUIRED", "Choose where the new product goes and the unit it is counted in");
      const parent = await prisma.item.findUnique({ where: { id: body.parentId }, select: { id: true, name: true } });
      if (!parent) throw new NotFoundError("Parent item");
      const unit = await prisma.unit.findFirst({ where: { code: body.unitCode }, select: { code: true } });
      if (!unit) throw new NotFoundError("Unit");
      const content = contentOf(unit.code);
      const factor = body.factor ?? (old?.class_id === LUBRICANT_CLASS && content ? 1 / content.amount : 1);
      Object.assign(row, {
        action: "create", new_item_id: "", new_item_name: "", unit_code: unit.code, factor: round(factor),
        parent_id: parent.id, parent_name: parent.name, note: "a new product, created by the migration",
      });
    }
    row.checked = stamp;
    writeItems(all);
    return success({ oldId, action: row.action, checked: row.checked });
  });
};

export default routes;
