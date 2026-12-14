-- A site may have its own purchase price (P.Price); none means it shares the Order Pricing one.
ALTER TABLE `SiteItemPrice` ADD COLUMN `purchasePrice` DECIMAL(18, 2) NULL;
