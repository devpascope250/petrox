-- Out of System › Set alerts: one minimum per pack (old tbl_item_assign.iMin).
ALTER TABLE `ItemUnit` ADD COLUMN `minStock` DECIMAL(18, 2) NULL;
