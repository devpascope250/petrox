-- The day a fuel requisition is asked on, typed by the station. Existing ones take
-- the Kigali day they were typed (the old system's req_date was that same day).
ALTER TABLE `Requisition` ADD COLUMN `requisitionDate` DATE NULL;
UPDATE `Requisition` SET `requisitionDate` = DATE(DATE_ADD(`createdAt`, INTERVAL 2 HOUR));
ALTER TABLE `Requisition` MODIFY `requisitionDate` DATE NOT NULL;
