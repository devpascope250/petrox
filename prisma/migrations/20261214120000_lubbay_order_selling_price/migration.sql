-- Order Pricing carries the unit selling price (U/S.Price) beside the purchase price, as the old tbl_item_price did.
ALTER TABLE `LubBayOrderPrice` ADD COLUMN `sellingPrice` DECIMAL(18, 2) NULL;
