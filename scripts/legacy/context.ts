/**
 * What every migration step shares: the new database (Prisma), the old one
 * (read through the same connection as `<LEGACY_DB>.<table>`), the map from
 * old ids to new ones, the review CSVs, and the step report.
 *
 * The old dump is loaded beside the new database as its own schema
 * (`ikwim_old` by default, `LEGACY_DB` to change it) and is only ever read —
 * except `legacy_id_map`, which lives there so the new schema stays exactly
 * what Prisma's migrations made.
 */
import fs from "node:fs";
import path from "node:path";
import type { Prisma } from "../../prisma/generated/prisma/client.js";

export const LEGACY_DB = process.env.LEGACY_DB ?? "ikwim_old";
/**
 * Where the old history starts: what moved on or after this day is carried
 * over and replayed. The user chose 2025-01-01 (2026-12-08). A calendar day.
 */
export const HISTORY_FROM = process.env.LEGACY_HISTORY_FROM ?? "2025-01-01";

/**
 * Where the old system's sale pictures (pump display, plate) are read from:
 * `<LEGACY_IMAGES_URL>/<file name>`. The picture store (upload.ikwim.com)
 * serves the very folder the old app wrote to (mis.ikwim.com/api/images), so
 * old and new pictures share one address. The record keeps the full address
 * (staticUrl leaves an https URL as it is). Links written before this changed
 * are moved over by `pnpm legacy:picture-links`.
 */
/**
 * Old units in one new pack (12 litres in a 12X1L carton, 208 in a drum): 1 ÷ the
 * map's factor. The map keeps the factor to 6 decimals, so 1/208 comes back as
 * 0.004808 → 207.987; the error grows with the pack (about n² × 0.0000005), so
 * a count that close to a whole number is that whole number.
 */
export function oldPerPack(factor: number): number {
  const n = 1 / factor;
  const whole = Math.round(n);
  return Math.abs(n - whole) <= Math.max(0.001, whole * whole * 0.000001) ? whole : n;
}

export const LEGACY_IMAGES_URL = (process.env.LEGACY_IMAGES_URL ?? "https://upload.ikwim.com/images").replace(/\/+$/, "");
/** The old app wrote `404.png` when no picture was taken; that file does not exist. */
export const NO_OLD_PICTURE = "404.png";
export function oldImageUrl(name: string | null | undefined): string | null {
  const file = name?.trim();
  if (!file || file === NO_OLD_PICTURE) return null;
  return `${LEGACY_IMAGES_URL}/${encodeURIComponent(file)}`;
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(HISTORY_FROM)) throw new Error(`LEGACY_HISTORY_FROM must be a day like 2025-01-01, not "${HISTORY_FROM}"`);
if (!/^\w+$/.test(LEGACY_DB)) throw new Error(`LEGACY_DB must be a plain schema name, got "${LEGACY_DB}"`);

export const MATCH_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "matches");

export type Tx = Prisma.TransactionClient;

/** `{old}` in the SQL is replaced by the legacy schema name. Read-only by convention: SELECT only. */
export async function readOld<T>(tx: Tx, sql: string, ...params: unknown[]): Promise<T[]> {
  if (!/^\s*select\b/i.test(sql)) throw new Error("readOld runs SELECTs only");
  return tx.$queryRawUnsafe<T[]>(sql.replaceAll("{old}", `\`${LEGACY_DB}\``), ...params);
}

/**
 * DDL commits in MySQL, so this runs once, outside any step's transaction —
 * inside one it would silently commit everything done so far.
 */
export async function ensureIdMap(db: Pick<Tx, "$executeRawUnsafe" | "$queryRawUnsafe">) {
  await db.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`${LEGACY_DB}\`.legacy_id_map (
      old_table  VARCHAR(64)  NOT NULL,
      old_id     VARCHAR(64)  NOT NULL,
      new_table  VARCHAR(64)  NOT NULL,
      new_id     VARCHAR(191) NOT NULL,
      action     ENUM('created','matched','central') NOT NULL,
      created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (old_table, old_id),
      KEY by_new (new_table, new_id)
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Added after the first runs: old quantity × factor = quantity in the new unit (items only).
  const [hasFactor] = await db.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema = ? AND table_name = 'legacy_id_map' AND column_name = 'factor'`, LEGACY_DB);
  if (!Number(hasFactor.n)) await db.$executeRawUnsafe(`ALTER TABLE \`${LEGACY_DB}\`.legacy_id_map ADD COLUMN factor DECIMAL(18,6) NULL`);
  // Which phases were applied, so a phase never runs before the one it builds on.
  await db.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`${LEGACY_DB}\`.legacy_phase_log (
      phase      VARCHAR(32) NOT NULL PRIMARY KEY,
      applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      history_from DATE NOT NULL
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // A top-up moves card and wallet balances by what moved in the old system since
  // the last run: these hold the old values that run saw (see steps/topup.ts).
  await db.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`${LEGACY_DB}\`.legacy_prev_cards (
      card_id INT NOT NULL PRIMARY KEY,
      balance DECIMAL(18, 2) NOT NULL
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`${LEGACY_DB}\`.legacy_prev_advances (
      id INT NOT NULL PRIMARY KEY,
      remaining DECIMAL(18, 2) NOT NULL
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

/**
 * Where a step stopped reading an old ledger: the highest old id it carried
 * over. A top-up reads only what came after. Kept in the id map as
 * (`watermark:<step>`, <old table>) → the id.
 *
 * Production was built on 2026-12-14 from an export whose last ids are these;
 * a database built then has no watermark yet, so they stand in for it.
 */
export const FIRST_EXPORT_LAST_IDS: Record<string, number> = {
  tbl_transaction: 150404, tbl_po_transaction: 4986, tbl_reg_po: 5641, tbl_time_table: 38212, tbl_pump_attender: 27316,
};

export async function watermark(ids: IdMap, step: string, oldTable: string): Promise<number> {
  const stored = await ids.get(`watermark:${step}`, oldTable);
  if (stored !== undefined) return Number(stored);
  const first = FIRST_EXPORT_LAST_IDS[oldTable];
  if (first === undefined) throw new Error(`no watermark for ${step} on ${oldTable}`);
  return first;
}

export async function setWatermark(ids: IdMap, step: string, oldTable: string, lastId: number) {
  if (await ids.has(`watermark:${step}`, oldTable)) await ids.remap(`watermark:${step}`, oldTable, String(lastId), "created");
  else await ids.set(`watermark:${step}`, oldTable, "watermark", String(lastId), "created");
}

/** The highest id of an old table, as it is now. */
export async function lastOldId(tx: Tx, oldTable: string, idColumn: string) {
  const [row] = await readOld<{ id: unknown }>(tx, `SELECT MAX(\`${idColumn}\`) id FROM {old}.\`${oldTable}\``);
  return Number(row?.id ?? 0);
}

export class IdMap {
  private cache = new Map<string, Map<string, string>>();
  constructor(private tx: Tx) {}

  private async load(oldTable: string) {
    let map = this.cache.get(oldTable);
    if (!map) {
      const rows = await this.tx.$queryRawUnsafe<{ old_id: string; new_id: string }[]>(
        `SELECT old_id, new_id FROM \`${LEGACY_DB}\`.legacy_id_map WHERE old_table = ?`, oldTable);
      map = new Map(rows.map((r) => [r.old_id, r.new_id]));
      this.cache.set(oldTable, map);
    }
    return map;
  }

  /** The new id an old row became, or undefined if it hasn't been migrated. */
  async get(oldTable: string, oldId: string | number | null | undefined) {
    if (oldId === null || oldId === undefined || oldId === "") return undefined;
    return (await this.load(oldTable)).get(String(oldId));
  }

  /** Every old id of a table with its new id and factor — for the steps that convert quantities. */
  async all(oldTable: string) {
    const rows = await this.tx.$queryRawUnsafe<{ old_id: string; new_id: string; factor: unknown }[]>(
      `SELECT old_id, new_id, factor FROM \`${LEGACY_DB}\`.legacy_id_map WHERE old_table = ?`, oldTable);
    return new Map(rows.map((r) => [r.old_id, { newId: r.new_id, factor: r.factor === null ? 1 : Number(r.factor) }]));
  }

  async has(oldTable: string, oldId: string | number) {
    return (await this.load(oldTable)).has(String(oldId));
  }

  async set(oldTable: string, oldId: string | number, newTable: string, newId: string, action: "created" | "matched" | "central", factor?: number) {
    await this.tx.$executeRawUnsafe(
      `INSERT INTO \`${LEGACY_DB}\`.legacy_id_map (old_table, old_id, new_table, new_id, action, factor) VALUES (?, ?, ?, ?, ?, ?)`,
      oldTable, String(oldId), newTable, newId, action, factor ?? null);
    (await this.load(oldTable)).set(String(oldId), newId);
  }

  /** Forget every old row of a table: the next run carries it over again (see lubbay-reset). Returns how many. */
  async forget(oldTable: string) {
    const n = await this.tx.$executeRawUnsafe(`DELETE FROM \`${LEGACY_DB}\`.legacy_id_map WHERE old_table = ?`, oldTable);
    this.cache.delete(oldTable);
    return Number(n);
  }

  /** Point an old row at another new row (a reviewed mapping changed). */
  async remap(oldTable: string, oldId: string | number, newId: string, action: "created" | "matched", factor?: number) {
    await this.tx.$executeRawUnsafe(
      `UPDATE \`${LEGACY_DB}\`.legacy_id_map SET new_id = ?, action = ?, factor = ? WHERE old_table = ? AND old_id = ?`,
      newId, action, factor ?? null, oldTable, String(oldId));
    (await this.load(oldTable)).set(String(oldId), newId);
  }
}

/** Per old row: what became of it. Nothing leaves a step without one of these. */
export class Report {
  readonly counts = { created: 0, matched: 0, skipped: 0, rejected: 0, existing: 0 };
  readonly rejects: Array<{ table: string; oldId: string; reason: string }> = [];
  readonly skips: Array<{ table: string; oldId: string; reason: string }> = [];
  constructor(readonly step: string) {}
  created() { this.counts.created++; }
  matched() { this.counts.matched++; }
  existing() { this.counts.existing++; }
  skip(table: string, oldId: string | number, reason: string) { this.counts.skipped++; this.skips.push({ table, oldId: String(oldId), reason }); }
  reject(table: string, oldId: string | number, reason: string) { this.counts.rejected++; this.rejects.push({ table, oldId: String(oldId), reason }); }
}

// ── Review CSVs ────────────────────────────────────────────────────────────
// A step whose old rows may already exist in the new database (sites,
// suppliers, …) writes a CSV of suggested matches the first time; a person
// checks the `action` column, and the next run follows it.

/** `central`: an old site that is LubBay's central level. `credit`: an old pay mode meaning "not paid, on the client's account". */
export type MatchAction = "match" | "create" | "skip" | "central" | "credit";
export type MatchRow = { old_id: string; old_name: string; action: MatchAction; new_id: string; new_name: string; note: string };
const COLUMNS: Array<keyof MatchRow> = ["old_id", "old_name", "action", "new_id", "new_name", "note"];

export const quote = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim()));
}

export function matchFile(name: string) {
  return path.join(MATCH_DIR, `${name}.csv`);
}

export function readMatches(name: string): MatchRow[] | null {
  const file = matchFile(name);
  if (!fs.existsSync(file)) return null;
  const [header, ...rows] = parseCsv(fs.readFileSync(file, "utf8"));
  const at = (col: keyof MatchRow) => header.indexOf(col);
  return rows.map((r) => {
    const row = Object.fromEntries(COLUMNS.map((c) => [c, (r[at(c)] ?? "").trim()])) as MatchRow;
    if (!["match", "create", "skip", "central", "credit"].includes(row.action)) {
      throw new Error(`${file}: old_id ${row.old_id} has action "${row.action}" — use match, create, skip, central or credit`);
    }
    if (row.action === "match" && !row.new_id) throw new Error(`${file}: old_id ${row.old_id} is "match" but has no new_id`);
    return row;
  });
}

export function writeMatches(name: string, rows: MatchRow[]) {
  fs.mkdirSync(MATCH_DIR, { recursive: true });
  const text = [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => quote(r[c] ?? "")).join(","))].join("\n") + "\n";
  fs.writeFileSync(matchFile(name), text);
}

/** Upper case, letters and digits only, single spaces. LUB/RUB are the same word in site names. */
export function normalizeName(name: string | null | undefined) {
  return (name ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

export const clean = (v: string | null | undefined) => {
  const s = (v ?? "").toString().trim();
  return s ? s : null;
};

/**
 * Who the migration's documents and prices are "by": LEGACY_ACTOR_EMAIL, else
 * the first System Administrator. The app needs a creator on them.
 */
export async function migrationActor(tx: Tx) {
  const email = process.env.LEGACY_ACTOR_EMAIL;
  const user = email
    ? await tx.user.findUnique({ where: { email }, select: { id: true, email: true } })
    : await tx.user.findFirst({ where: { role: { name: "System Administrator" }, isActive: true }, orderBy: { createdAt: "asc" }, select: { id: true, email: true } });
  if (!user) throw new Error(email ? `LEGACY_ACTOR_EMAIL ${email} is not a user` : "No active System Administrator to sign the migration with");
  return user;
}
