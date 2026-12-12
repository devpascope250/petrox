import { z } from "zod";

/**
 * A column sort a list was asked for. Only what the endpoint lists in its own
 * `allowed` map is ever sorted on; anything else falls back to its usual order.
 */
export const sortQuerySchema = z.object({
  sortBy: z.string().max(40).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
});
export type SortQuery = z.infer<typeof sortQuerySchema>;

type Dir = "asc" | "desc";

/**
 * The orderBy for a list: the asked-for column first (when the endpoint allows
 * it), then the list's own order, which also keeps equal rows in a stable order
 * from page to page.
 */
export function orderByOf<O>(query: SortQuery, allowed: Record<string, (dir: Dir) => O>, fallback: O[]): O[] {
  const pick = query.sortBy && Object.hasOwn(allowed, query.sortBy) ? allowed[query.sortBy] : undefined;
  return pick ? [pick(query.sortDir ?? "asc"), ...fallback] : fallback;
}

type Field = { name: string; kind: string; type: string; isList: boolean };
type Models = Record<string, { fields: Field[] }>;
let models: Models | null = null;

/**
 * Hands the sorting helper the schema's models, read from the client at start
 * (the prisma plugin calls this). Prisma keeps them on the client; if a future
 * version moves them, `sortedBy` falls back to each list's own order and the
 * list-sorting test fails, so the change cannot go unnoticed.
 */
export function registerSortableModels(client: unknown) {
  models = (client as { _runtimeDataModel?: { models: Models } })._runtimeDataModel?.models ?? null;
}
export function sortableModelsKnown() {
  return models !== null;
}

/** Never sorted on, even when present: ordering by them would leak them. */
const SECRET = /password|hash|token|secret|pin$|pin[A-Z]|apikey|otp/i;
/** Columns that do not order meaningfully. */
const UNSORTABLE = new Set(["Json", "Bytes"]);
/** How far a path may reach: the row, its parent, and the parent's parent (cuve.site.name). */
const MAX_DEPTH = 3;

/**
 * The orderBy for `sortBy` read as a path from `model`: a column of the row
 * (`amount`), or of a record it belongs to (`site.name`, `cuve.site.name`).
 * Only real, single-valued, non-secret columns are taken; anything else, or no
 * sort at all, leaves the list's own order. That order always follows, so equal
 * rows keep a stable order from page to page.
 */
export function sortedBy<const O>(model: string, asked: object, fallback: readonly O[]): O[] {
  const own = [...fallback];
  const query = asked as Partial<SortQuery>;
  const path = query.sortBy?.split(".") ?? [];
  if (!models || path.length === 0 || path.length > MAX_DEPTH) return own;
  let current = models[model];
  // "items._count": by how many related rows a record has (Prisma orders by a relation's count).
  if (path.at(-1) === "_count" && path.length >= 2) {
    for (let i = 0; i < path.length - 1; i++) {
      const field = current?.fields.find((f) => f.name === path[i]);
      if (!field || field.kind !== "object" || SECRET.test(field.name)) return own;
      const last = i === path.length - 2;
      if (last !== field.isList) return own;
      current = models[field.type];
    }
    const dir = query.sortDir ?? "asc";
    const counted = path.slice(0, -1).reduceRight<unknown>((inner, key) => ({ [key]: inner }), { _count: dir }) as O;
    return [counted, ...own];
  }
  for (let i = 0; i < path.length; i++) {
    const field = current?.fields.find((f) => f.name === path[i]);
    if (!field || field.isList || SECRET.test(field.name)) return own;
    const last = i === path.length - 1;
    if (last ? field.kind === "object" || UNSORTABLE.has(field.type) : field.kind !== "object") return own;
    if (!last) current = models[field.type];
  }
  const dir = query.sortDir ?? "asc";
  const order = path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), dir) as O;
  return [order, ...own];
}

/**
 * For a report worked out in memory: sorts its rows by `sortBy` read as a path
 * into a row (`closingBookStock`, `depot.name`), numbers and dates as such.
 * Returns false (rows untouched) when nothing usable was asked, so the report
 * keeps its own order.
 */
export function sortRowsBy(rows: object[], asked: object): boolean {
  const query = asked as Partial<SortQuery>;
  const path = query.sortBy?.split(".") ?? [];
  if (path.length === 0 || path.length > MAX_DEPTH || path.some((key) => SECRET.test(key) || key.startsWith("__"))) return false;
  const read = (row: object): unknown =>
    path.reduce<unknown>((v, key) => (v && typeof v === "object" && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined), row);
  // Dates and Prisma Decimals become numbers; any other object is not sortable.
  const plain = (v: unknown): unknown =>
    v instanceof Date ? v.getTime()
      : v && typeof v === "object" && typeof (v as { toNumber?: unknown }).toNumber === "function" ? (v as { toNumber(): number }).toNumber()
        : v;
  const sample = rows.map((row) => plain(read(row))).find((v) => v != null);
  if (sample === undefined || typeof sample === "object") return false;
  const dir = query.sortDir === "desc" ? -1 : 1;
  const keyed = rows.map((row) => ({ row, v: plain(read(row)) }));
  keyed.sort((a, b) => {
    if (a.v == null) return b.v == null ? 0 : 1;
    if (b.v == null) return -1;
    const x = a.v;
    const y = b.v;
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return c * dir;
  });
  keyed.forEach((k, i) => (rows[i] = k.row));
  return true;
}
