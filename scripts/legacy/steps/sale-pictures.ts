/**
 * sale-pictures — links the pictures of old fuel sales that were carried over
 * before fuel-history wrote them (fuel-history now writes them itself).
 *
 *   tbl_transaction.image       → GeneralTransaction.displayPictureUrl (pump display)
 *   tbl_transaction.plate_image → GeneralTransaction.platePictureUrl
 *
 * Each becomes `<LEGACY_IMAGES_URL>/<file>`, served by the picture store from the old folder.
 * `404.png` (no picture taken) is left empty. Only an empty column is filled:
 * a picture the new app holds is never replaced, so running it again changes nothing.
 */
import { LEGACY_DB, LEGACY_IMAGES_URL, oldImageUrl, readOld, type IdMap, type Report, type Tx } from "../context.js";

export async function migrateSalePictures(tx: Tx, _ids: IdMap, report: Report) {
  const rows = await readOld<{ oldId: number | bigint; newId: string; image: string | null; plate: string | null }>(tx, `
    SELECT t.trans_id oldId, m.new_id newId, t.image, t.plate_image plate
    FROM {old}.legacy_id_map m
    JOIN {old}.tbl_transaction t ON t.trans_id = CAST(m.old_id AS UNSIGNED)
    WHERE m.old_table = 'tbl_transaction' AND m.new_table = 'GeneralTransaction'`);
  const sales = new Map((await tx.generalTransaction.findMany({
    where: { id: { in: rows.map((r) => r.newId) } },
    select: { id: true, displayPictureUrl: true, platePictureUrl: true },
  })).map((g) => [g.id, g]));

  const tally = { display: 0, plate: 0, kept: 0, none: 0, gone: 0 };
  const writes: Array<[string, string | null, string | null]> = [];
  for (const r of rows) {
    const sale = sales.get(r.newId);
    if (!sale) { tally.gone++; continue; }
    const display = sale.displayPictureUrl ? null : oldImageUrl(r.image);
    const plate = sale.platePictureUrl ? null : oldImageUrl(r.plate);
    if ((sale.displayPictureUrl && oldImageUrl(r.image)) || (sale.platePictureUrl && oldImageUrl(r.plate))) tally.kept++;
    if (!display && !plate) { if (!oldImageUrl(r.image) && !oldImageUrl(r.plate)) tally.none++; report.existing(); continue; }
    if (display) tally.display++;
    if (plate) tally.plate++;
    writes.push([r.newId, display, plate]);
    report.created();
  }
  for (let i = 0; i < writes.length; i += 1000) {
    const part = writes.slice(i, i + 1000);
    // One statement per chunk; COALESCE keeps whatever is already there.
    await tx.$executeRawUnsafe(`
      UPDATE GeneralTransaction g JOIN (${part.map(() => "SELECT ? id, ? display, ? plate").join(" UNION ALL ")}) p ON p.id = g.id
      SET g.displayPictureUrl = COALESCE(g.displayPictureUrl, p.display), g.platePictureUrl = COALESCE(g.platePictureUrl, p.plate)`,
      ...part.flat());
  }
  report.skips.push({ table: "tbl_transaction", oldId: "-", reason:
    `NOTE ${rows.length} carried-over sales from ${LEGACY_DB}: ${tally.display} display and ${tally.plate} plate pictures linked under ${LEGACY_IMAGES_URL}; `
    + `${tally.none} had none (or 404.png); ${tally.kept} already had a picture in the new app, kept; ${tally.gone} no longer in the new app` });
}
