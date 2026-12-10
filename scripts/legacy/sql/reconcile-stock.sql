-- Shop / LubBay stock: old balance (tbl_item_stock × factor) against the new
-- ledger (central = batches' onHand, sites = LubBaySiteStock), per unit and place.
-- Run after `pnpm legacy:migrate stock --apply`. Fuel (AGO, PMS) is expected to
-- differ: it goes to the tanks, not LubBay. Schemas: ikwim_old (old), petrox (new).
WITH old AS (
  SELECT m.new_id unit_id, sm.new_id place, SUM(s.iquantity) * m.factor q
  FROM ikwim_old.tbl_item_stock s
  JOIN ikwim_old.legacy_id_map m  ON m.old_table = 'tbl_item_assign' AND m.old_id = s.iassign_id
  JOIN ikwim_old.legacy_id_map sm ON sm.old_table = 'tbl_sites' AND sm.old_id = s.isite_id
  GROUP BY m.new_id, sm.new_id, m.factor),
oldsum AS (SELECT unit_id, place, SUM(q) q FROM old GROUP BY unit_id, place HAVING ABS(SUM(q)) > 0.004),
new AS (
  SELECT b.itemUnitId COLLATE utf8mb4_unicode_ci unit_id, 'central' place, SUM(b.onHand) q
  FROM petrox.LubBayBatch b GROUP BY b.itemUnitId HAVING SUM(b.onHand) <> 0
  UNION ALL
  SELECT b.itemUnitId, ss.siteId, SUM(ss.quantity)
  FROM petrox.LubBaySiteStock ss JOIN petrox.LubBayBatch b ON b.id = ss.batchId GROUP BY b.itemUnitId, ss.siteId)
SELECT i.name item, un.code unit, COALESCE(s.name, o.place) place, ROUND(o.q, 3) old_quantity, n.q new_quantity,
       IF(ABS(COALESCE(o.q, 0) - COALESCE(n.q, 0)) < 0.011, 'ok', 'DIFFERS') result
FROM oldsum o
LEFT JOIN new n ON n.unit_id = o.unit_id COLLATE utf8mb4_unicode_ci AND n.place = o.place COLLATE utf8mb4_unicode_ci
JOIN petrox.ItemUnit iu ON iu.id = o.unit_id COLLATE utf8mb4_unicode_ci
JOIN petrox.Item i ON i.id = iu.itemId
JOIN petrox.Unit un ON un.id = iu.unitId
LEFT JOIN petrox.TblSite s ON s.id = o.place COLLATE utf8mb4_unicode_ci
ORDER BY result, place, item;
