/**
 * Clients and what hangs off them: card types, clients (with their portal
 * users), cards, card assignments, cars, and the card balances.
 *
 *   tbl_card_type   → CardType        by name (Pre-Paid = Prepay …), else created
 *   tbl_clients     → Client          status 1 and 2 are working clients (both hold cards);
 *                                     the PIN is hashed the new way; the client code kept
 *                                     when it is the client's own (only 330 of 1502 are unique)
 *   tbl_users (CLIENT, with a password) → User of that client
 *   tbl_cards       → Card            balance as it is; a number or serial used twice is
 *                                     kept on the first card only
 *   tbl_card_copy   → CardCopy        the main assignment (card_copy_id = card_id) has no copy card
 *   client_cars     → ClientCar (+ ClientCarCardAssignment to the copy it uses)
 * Each card holding money gets an ADJUSTMENT on its main assignment saying
 * where the balance came from, so the card's ledger explains it.
 */
import { Prisma } from "../../../prisma/generated/prisma/client.js";
import { emailSchema } from "../../../src/shared/validation/index.js";
import { generateClientCode } from "../../../src/utils/crypto.js";
import { hashClientPin } from "../../../src/modules/clients/client-pin.js";
import { hashCardPin } from "../../../src/modules/cards/card-pin.js";
import { clean, migrationActor, normalizeName, readOld, type IdMap, type Report, type Tx } from "../context.js";

const CARD_TYPES: Record<string, string> = { "PRE PAID": "Prepay", "POST PAID": "Postpay", MASTER: "Master", LOYALTY: "Loyality" };
const PROVINCES: Record<string, string> = { KIGALI: "Kigali", SOUTH: "South", WESTER: "West", WEST: "West", NORTH: "North", EAST: "East" };

function secret() {
  const s = process.env.PIN_HMAC_SECRET;
  if (!s) throw new Error("PIN_HMAC_SECRET is not set: PINs could not be hashed the way this server checks them");
  return s;
}

/** Old province / district / sector codes → the new Location ids, by name under their parent. */
async function locationMap(tx: Tx) {
  const all = await tx.location.findMany({ select: { id: true, name: true, parentId: true } });
  const under = (parentId: string | null, name: string) => all.find((l) => l.parentId === parentId && normalizeName(l.name) === normalizeName(name));
  const [provinces, districts, sectors] = await Promise.all([
    readOld<{ provincecode: number; provincename: string }>(tx, "SELECT provincecode, provincename FROM {old}.provinces"),
    readOld<{ districtcode: number; namedistrict: string; provincecode: number }>(tx, "SELECT districtcode, namedistrict, provincecode FROM {old}.districts"),
    readOld<{ sectorcode: number; namesector: string; districtcode: number }>(tx, "SELECT sectorcode, namesector, districtcode FROM {old}.sectors"),
  ]);
  const p = new Map<string, string>(), d = new Map<string, string>(), s = new Map<string, string>();
  for (const row of provinces) {
    const hit = under(null, PROVINCES[normalizeName(row.provincename).split(" ")[0]] ?? row.provincename);
    if (hit) p.set(String(row.provincecode), hit.id);
  }
  for (const row of districts) {
    const parent = p.get(String(row.provincecode));
    const hit = parent && under(parent, row.namedistrict);
    if (hit) d.set(String(row.districtcode), hit.id);
  }
  for (const row of sectors) {
    const parent = d.get(String(row.districtcode));
    const hit = parent && under(parent, row.namesector);
    if (hit) s.set(String(row.sectorcode), hit.id);
  }
  return { province: p, district: d, sector: s };
}

/**
 * Card.state here means free (0) / busy at a pump (1) / not usable (2). The old
 * system kept 1 on every card in use, so its 1 becomes free; 0 and 2 stay. The
 * old value is kept in legacyState.
 */
export const pumpState = (old: number | null | undefined) => (old === 1 ? 0 : old ?? 0);

export async function migrateClients(tx: Tx, ids: IdMap, report: Report) {
  const actor = await migrationActor(tx);
  const pinSecret = secret();

  // ── Card types ──
  for (const t of await readOld<{ type_id: number; name: string; status: number }>(tx, "SELECT type_id, name, status FROM {old}.tbl_card_type")) {
    if (await ids.has("tbl_card_type", t.type_id)) { report.existing(); continue; }
    const name = CARD_TYPES[normalizeName(t.name)] ?? t.name.trim();
    const found = await tx.cardType.findUnique({ where: { name }, select: { id: true } });
    const id = found?.id ?? (await tx.cardType.create({ data: { name, createdBy: actor.id, status: t.status === 1 ? "active" : "inactive" }, select: { id: true } })).id;
    await ids.set("tbl_card_type", t.type_id, "CardType", id, found ? "matched" : "created");
    if (found) report.matched(); else report.created();
  }

  // ── Clients ──
  const places = await locationMap(tx);
  const clients = await readOld<{
    clientId: number; client_name: string | null; phone_no: string | null; email: string | null; id_tino: string | null;
    pvnce: string | null; distr: string | null; sect: string | null; pin: string | null; client_code: string | null;
    status: number; subsidy_allowed: number | null; allow_bayselling: number | null;
  }>(tx, "SELECT clientId, client_name, phone_no, email, id_tino, pvnce, distr, sect, pin, client_code, status, subsidy_allowed, allow_bayselling FROM {old}.tbl_clients ORDER BY clientId");
  const codeUses = new Map<string, number>();
  for (const c of clients) { const code = clean(c.client_code); if (code) codeUses.set(code, (codeUses.get(code) ?? 0) + 1); }
  // Only clients the new system had before the migration are matched: two old clients with one name stay two.
  const migrated = new Set([...(await ids.all("tbl_clients")).values()].map((v) => v.newId));
  const before = (await tx.client.findMany({ select: { id: true, name: true } })).filter((x) => !migrated.has(x.id));
  for (const c of clients) {
    if (await ids.has("tbl_clients", c.clientId)) { report.existing(); continue; }
    const name = clean(c.client_name);
    const same = name ? before.find((x) => normalizeName(x.name) === normalizeName(name)) : undefined;
    if (same) { await ids.set("tbl_clients", c.clientId, "Client", same.id, "matched"); report.matched(); continue; }
    let code = clean(c.client_code);
    if (!code || codeUses.get(code)! > 1 || (await tx.client.findUnique({ where: { clientCode: code }, select: { id: true } }))) code = generateClientCode();
    const email = emailSchema.safeParse(c.email ?? "");
    const pin = clean(c.pin);
    const made = await tx.client.create({
      data: {
        clientCode: code, name, phone: clean(c.phone_no), email: email.success ? email.data : null, idTino: clean(c.id_tino),
        province: places.province.get(String(c.pvnce)) ?? null, district: places.district.get(String(c.distr)) ?? null, sector: places.sector.get(String(c.sect)) ?? null,
        status: c.status === 1 || c.status === 2, subsidyAllowed: Number(c.subsidy_allowed) === 1, bayCreditAllowed: Number(c.allow_bayselling) === 1,
        pinHash: pin ? hashClientPin(pin, pinSecret) : null,
      },
      select: { id: true },
    });
    await ids.set("tbl_clients", c.clientId, "Client", made.id, "created");
    report.created();
  }

  // ── Client users: the ones who could sign in (had a password) ──
  const clientRole = await tx.role.findFirst({ where: { name: "Client" }, select: { id: true } });
  if (!clientRole) throw new Error('The new database has no "Client" role');
  const clientUsers = await readOld<{ acc_id: number; acc_usn: string | null; f_name: string | null; l_name: string | null; email: string | null; mob: string | null; acc_pwd: string | null; stat: string | null; clientId: number | null }>(tx, `
    SELECT u.acc_id, u.acc_usn, u.f_name, u.l_name, u.email, u.mob, u.acc_pwd, u.stat, c.clientId
    FROM {old}.tbl_users u LEFT JOIN {old}.tbl_clients c ON c.acc_id = CAST(u.acc_id AS CHAR)
    WHERE u.role_id = 7 ORDER BY u.acc_id`);
  for (const u of clientUsers) {
    if (await ids.has("tbl_users", u.acc_id)) { report.existing(); continue; }
    if (!u.acc_pwd?.startsWith("$2")) { report.skip("tbl_users", u.acc_id, "client login that never had a password: invite them from the client's page"); continue; }
    const clientId = await ids.get("tbl_clients", u.clientId);
    if (!clientId) { report.skip("tbl_users", u.acc_id, "client login with no client"); continue; }
    // They signed in with their username (acc_usn): when it is an address, that is their email here.
    let free: string | null = null;
    for (const candidate of [u.acc_usn, u.email]) {
      const parsed = emailSchema.safeParse(candidate ?? "");
      if (parsed.success && !(await tx.user.findUnique({ where: { email: parsed.data }, select: { id: true } }))) { free = parsed.data; break; }
    }
    const made = await tx.user.create({
      data: {
        email: free ?? `old-client-${u.acc_id}@legacy.invalid`, firstName: clean(u.f_name) ?? "-", lastName: clean(u.l_name) ?? "-",
        passwordHash: u.acc_pwd, roleId: clientRole.id, clientId, position: "clientAdmin", isActive: u.stat === "1",
      },
      select: { id: true },
    });
    await ids.set("tbl_users", u.acc_id, "User", made.id, "created");
    report.created();
    if (!free) report.skips.push({ table: "tbl_users", oldId: String(u.acc_id), reason: `CREATED with a placeholder email: neither login "${u.acc_usn ?? ""}" nor email "${u.email ?? ""}" is usable or free` });
  }

  // ── Cards ──
  const cards = await readOld<{ card_id: number; card_no: string | null; serial_number: string | null; card_code: string | null; balance: number; availability: number; type: number | null; security_category: number | null; state: number; swap_status: number | null; inventory_status: number | null }>(tx,
    "SELECT card_id, card_no, serial_number, card_code, balance, availability, type, security_category, state, swap_status, inventory_status FROM {old}.tbl_cards ORDER BY card_id");
  const takenNo = new Set<string>(), takenSerial = new Set<string>();
  for (const k of cards) {
    if (await ids.has("tbl_cards", k.card_id)) { report.existing(); continue; }
    let number = clean(k.card_no), serial = clean(k.serial_number);
    const notes: string[] = [];
    if (number && (takenNo.has(number) || (await tx.card.findUnique({ where: { cardNumber: number }, select: { id: true } })))) { notes.push(`number ${number} already on another card`); number = null; }
    if (serial && (takenSerial.has(serial) || (await tx.card.findUnique({ where: { serialNumber: serial }, select: { id: true } })))) { notes.push(`serial ${serial} already on another card`); serial = null; }
    if (number) takenNo.add(number);
    if (serial) takenSerial.add(serial);
    const made = await tx.card.create({
      data: {
        cardNumber: number, serialNumber: serial, cardCode: clean(k.card_code), balance: new Prisma.Decimal(k.balance ?? 0).toDecimalPlaces(2),
        availability: k.availability === 1, cardTypeId: (await ids.get("tbl_card_type", k.type)) ?? null,
        securityCategory: k.security_category, state: pumpState(k.state), legacyState: k.state ?? null, swapStatus: k.swap_status, inventoryStatus: k.inventory_status,
      },
      select: { id: true },
    });
    await ids.set("tbl_cards", k.card_id, "Card", made.id.toString(), "created");
    report.created();
    if (notes.length) report.skips.push({ table: "tbl_cards", oldId: String(k.card_id), reason: `CREATED without: ${notes.join("; ")}` });
  }

  // ── Card assignments ──
  const copies = await readOld<{ copy_id: number; client_id: number; card_id: number; card_copy_id: number | null; last_index: number | null; pin: string | null; status: number }>(tx,
    "SELECT copy_id, client_id, card_id, card_copy_id, last_index, pin, status FROM {old}.tbl_card_copy ORDER BY copy_id");
  for (const c of copies) {
    if (await ids.has("tbl_card_copy", c.copy_id)) { report.existing(); continue; }
    const [clientId, cardId] = await Promise.all([ids.get("tbl_clients", c.client_id), ids.get("tbl_cards", c.card_id)]);
    if (!clientId || !cardId) { report.reject("tbl_card_copy", c.copy_id, `${!clientId ? `client ${c.client_id}` : `card ${c.card_id}`} was not carried over`); continue; }
    const isMain = !c.card_copy_id || c.card_copy_id === c.card_id;
    const copyCardId = isMain ? null : await ids.get("tbl_cards", c.card_copy_id);
    if (!isMain && !copyCardId) { report.reject("tbl_card_copy", c.copy_id, `copy card ${c.card_copy_id} was not carried over`); continue; }
    const pin = clean(c.pin);
    const made = await tx.cardCopy.create({
      data: {
        clientId, cardId: BigInt(cardId), cardCopyId: copyCardId ? BigInt(copyCardId) : null, lastIndex: Number(c.last_index) || 1,
        pin: pin ? hashCardPin(pin, pinSecret) : null, status: c.status === 1,
      },
      select: { id: true },
    });
    await ids.set("tbl_card_copy", c.copy_id, "CardCopy", made.id.toString(), "created");
    report.created();
  }

  // ── Opening card ledger: one ADJUSTMENT per card with money, on its main assignment ──
  for (const k of cards.filter((x) => Math.abs(Number(x.balance ?? 0)) >= 0.005)) {
    const key = `balance:${k.card_id}`;
    if (await ids.has("card_opening", key)) { report.existing(); continue; }
    const cardId = await ids.get("tbl_cards", k.card_id);
    if (!cardId) continue;
    const assignment = await tx.cardCopy.findFirst({
      where: { cardId: BigInt(cardId) }, orderBy: [{ status: "desc" }, { cardCopyId: { sort: "asc", nulls: "first" } }, { id: "asc" }], select: { id: true },
    });
    if (!assignment) { report.skips.push({ table: "tbl_cards", oldId: String(k.card_id), reason: `balance ${k.balance} kept on the card; it has no assignment to record it on` }); continue; }
    const amount = new Prisma.Decimal(k.balance).toDecimalPlaces(2);
    const tr = await tx.cardCopyTransaction.create({
      data: { carfdCopyId: assignment.id, type: "ADJUSTMENT", direction: amount.isNegative() ? "OUT" : "IN", amount: amount.abs(), createdById: actor.id },
      select: { id: true },
    });
    await ids.set("card_opening", key, "CardCopyTransaction", tr.id.toString(), "created");
  }

  // ── Cars ──
  const fuelItem = new Map<number, string>();
  for (const row of await readOld<{ categ_id: number; assign_id: number }>(tx,
    "SELECT uc.categ_id, a.assign_id FROM {old}.tbl_item_assign a JOIN {old}.tbl_ucateg uc ON uc.ucateg_id = a.catg_id WHERE uc.categ_id IN (1, 3)")) {
    const unitId = await ids.get("tbl_item_assign", row.assign_id);
    const unit = unitId ? await tx.itemUnit.findUnique({ where: { id: unitId }, select: { itemId: true } }) : null;
    if (unit && !fuelItem.has(row.categ_id)) fuelItem.set(row.categ_id, unit.itemId);
  }
  const ago = fuelItem.get(1);
  if (!ago) throw new Error("AGO has no new item — run the items step first");
  // What each plate was filled with most often, for the cars whose product was never set.
  const usual = new Map((await readOld<{ plate_no: string; categ_id: number }>(tx, `
    SELECT plate_no, categ_id FROM (
      SELECT t.plate_no, uc.categ_id, ROW_NUMBER() OVER (PARTITION BY t.plate_no ORDER BY COUNT(*) DESC) r
      FROM {old}.tbl_transaction t JOIN {old}.tbl_item_assign a ON a.assign_id = t.assign_id JOIN {old}.tbl_ucateg uc ON uc.ucateg_id = a.catg_id
      WHERE t.plate_no IS NOT NULL AND t.plate_no <> '' AND uc.categ_id IN (1, 3) GROUP BY t.plate_no, uc.categ_id) x WHERE r = 1`))
    .map((r) => [normalizeName(r.plate_no), r.categ_id]));
  // Failing that, what the car's card bought most often.
  const byCard = new Map((await readOld<{ card_id: number; categ_id: number }>(tx, `
    SELECT card_id, categ_id FROM (
      SELECT t.card_id, uc.categ_id, ROW_NUMBER() OVER (PARTITION BY t.card_id ORDER BY COUNT(*) DESC) r
      FROM {old}.tbl_transaction t JOIN {old}.tbl_item_assign a ON a.assign_id = t.assign_id JOIN {old}.tbl_ucateg uc ON uc.ucateg_id = a.catg_id
      WHERE t.card_id IS NOT NULL AND t.card_id <> 0 AND uc.categ_id IN (1, 3) GROUP BY t.card_id, uc.categ_id) x WHERE r = 1`))
    .map((r) => [String(r.card_id), r.categ_id]));
  const cars = await readOld<{ plate_id: number; client_id: string | null; card_id: string | null; plate_no: string | null; car_sts: number; productId: number | null; apply_subsidy: number | null; tank_capacity: number | null }>(tx,
    "SELECT plate_id, client_id, card_id, plate_no, car_sts, productId, apply_subsidy, tank_capacity FROM {old}.client_cars ORDER BY plate_id");
  const copyByCard = new Map<string, number>();
  for (const c of copies) copyByCard.set(`${c.client_id}|${c.card_copy_id || c.card_id}`, c.copy_id);
  let guessed = 0;
  for (const car of cars) {
    if (await ids.has("client_cars", car.plate_id)) { report.existing(); continue; }
    const clientId = await ids.get("tbl_clients", car.client_id);
    const plate = clean(car.plate_no);
    if (!clientId) { report.reject("client_cars", car.plate_id, `client ${car.client_id} was not carried over`); continue; }
    if (!plate) { report.skip("client_cars", car.plate_id, "no plate number"); continue; }
    const product = car.productId ?? usual.get(normalizeName(plate)) ?? (car.card_id ? byCard.get(String(car.card_id)) : undefined) ?? null;
    if (!product) guessed++;
    const made = await tx.clientCar.create({
      data: {
        clientId, plateNo: plate, itemId: fuelItem.get(product ?? 1) ?? ago, tancapacity: new Prisma.Decimal(car.tank_capacity ?? 0),
        status: car.car_sts === 1 ? "active" : "inactive", subsidyAllowed: Number(car.apply_subsidy) === 1,
      },
      select: { id: true },
    });
    await ids.set("client_cars", car.plate_id, "ClientCar", made.id, "created");
    report.created();
    const copyId = car.card_id ? copyByCard.get(`${car.client_id}|${car.card_id}`) : undefined;
    const cardCopyId = copyId ? await ids.get("tbl_card_copy", copyId) : undefined;
    if (cardCopyId) await tx.clientCarCardAssignment.create({ data: { clientCarId: made.id, cardCopyId: BigInt(cardCopyId), status: car.car_sts === 1 ? "active" : "inactive" } });
  }
  if (guessed) report.skips.push({ table: "client_cars", oldId: "*", reason: `${guessed} cars had no fuel set, and neither their plate nor their card ever bought fuel: set to AGO — check them (a car's fuel is enforced at the pump)` });
}
