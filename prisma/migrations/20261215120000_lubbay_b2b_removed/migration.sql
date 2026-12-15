-- LubBay B2B is retired (2026-12-15): selling to a client is a site sale, as in the old system.
-- Stops here, changing nothing, if anything was ever recorded in it.
CREATE TEMPORARY TABLE `_b2b_empty` (`ok` INT NOT NULL);
INSERT INTO `_b2b_empty` SELECT IF(
  (SELECT COUNT(*) FROM `LubBayB2BClient`) + (SELECT COUNT(*) FROM `LubBayB2BQuotation`) + (SELECT COUNT(*) FROM `LubBayB2BOrder`)
  + (SELECT COUNT(*) FROM `LubBayB2BPayment`) + (SELECT COUNT(*) FROM `LubBayStockMove` WHERE `kind` = 'b2bSale')
  + (SELECT COUNT(*) FROM `ModuleApprover` WHERE `type` = 'LUBBAY_B2B') + (SELECT COUNT(*) FROM `ApprovalDecision` WHERE `type` = 'LUBBAY_B2B')
  + (SELECT COUNT(*) FROM `ApprovalLink` WHERE `type` = 'LUBBAY_B2B') = 0, 1, NULL);
DROP TEMPORARY TABLE `_b2b_empty`;

-- Its menus, with their permissions and the roles' rights on them.
DELETE rp FROM `RolePermissions` rp JOIN `Permission` p ON p.`id` = rp.`permissionId` JOIN `Module` m ON m.`id` = p.`moduleId`
  WHERE m.`code` IN ('LUBBAY_B2B_CLIENTS', 'LUBBAY_B2B_QUOTATIONS', 'LUBBAY_B2B_ORDERS', 'LUBBAY_B2B_REPORT', 'LUBBAY_B2B');
DELETE p FROM `Permission` p JOIN `Module` m ON m.`id` = p.`moduleId`
  WHERE m.`code` IN ('LUBBAY_B2B_CLIENTS', 'LUBBAY_B2B_QUOTATIONS', 'LUBBAY_B2B_ORDERS', 'LUBBAY_B2B_REPORT', 'LUBBAY_B2B');
DELETE FROM `Module` WHERE `code` IN ('LUBBAY_B2B_CLIENTS', 'LUBBAY_B2B_QUOTATIONS', 'LUBBAY_B2B_ORDERS', 'LUBBAY_B2B_REPORT');
DELETE FROM `Module` WHERE `code` = 'LUBBAY_B2B';

-- DropForeignKey
ALTER TABLE `LubBayB2BOrder` DROP FOREIGN KEY `LubBayB2BOrder_clientId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrder` DROP FOREIGN KEY `LubBayB2BOrder_createdBy_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrder` DROP FOREIGN KEY `LubBayB2BOrder_decidedBy_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrder` DROP FOREIGN KEY `LubBayB2BOrder_quotationId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrderLine` DROP FOREIGN KEY `LubBayB2BOrderLine_itemId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrderLine` DROP FOREIGN KEY `LubBayB2BOrderLine_itemUnitId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrderLine` DROP FOREIGN KEY `LubBayB2BOrderLine_orderId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrderPick` DROP FOREIGN KEY `LubBayB2BOrderPick_batchId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BOrderPick` DROP FOREIGN KEY `LubBayB2BOrderPick_lineId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BPayment` DROP FOREIGN KEY `LubBayB2BPayment_cancelledBy_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BPayment` DROP FOREIGN KEY `LubBayB2BPayment_createdBy_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BPayment` DROP FOREIGN KEY `LubBayB2BPayment_modeId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BPayment` DROP FOREIGN KEY `LubBayB2BPayment_quotationId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BQuotation` DROP FOREIGN KEY `LubBayB2BQuotation_clientId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BQuotation` DROP FOREIGN KEY `LubBayB2BQuotation_createdBy_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BQuotation` DROP FOREIGN KEY `LubBayB2BQuotation_paymentConfirmedBy_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BQuotationLine` DROP FOREIGN KEY `LubBayB2BQuotationLine_itemId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BQuotationLine` DROP FOREIGN KEY `LubBayB2BQuotationLine_itemUnitId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayB2BQuotationLine` DROP FOREIGN KEY `LubBayB2BQuotationLine_quotationId_fkey`;

-- DropForeignKey
ALTER TABLE `LubBayStockMove` DROP FOREIGN KEY `LubBayStockMove_b2bOrderId_fkey`;

-- DropIndex
DROP INDEX `LubBayStockMove_b2bOrderId_fkey` ON `LubBayStockMove`;

-- AlterTable
ALTER TABLE `ApprovalDecision` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE', 'EXPENSE') NOT NULL;

-- AlterTable
ALTER TABLE `ApprovalLink` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE', 'EXPENSE') NOT NULL;

-- AlterTable
ALTER TABLE `LubBayStockMove` DROP COLUMN `b2bOrderId`,
    MODIFY `kind` ENUM('receipt', 'transferOut', 'transferIn', 'transferShort', 'transferReturn', 'sale', 'saleReturn', 'countAdjust', 'packOpenOut', 'packOpenIn', 'returnOut', 'returnIn', 'returnShort') NOT NULL;

-- AlterTable
ALTER TABLE `ModuleApprover` MODIFY `type` ENUM('LUBBAY_RECEIPT', 'LUBBAY_TRANSFER', 'LUBBAY_COUNT', 'LUBBAY_SALE', 'LUBBAY_REQUISITION', 'WALLET_DEPOSIT', 'FUEL_REQUISITION', 'CLIENT_INVOICE', 'EXPENSE') NOT NULL;

-- DropTable
DROP TABLE `LubBayB2BClient`;

-- DropTable
DROP TABLE `LubBayB2BOrder`;

-- DropTable
DROP TABLE `LubBayB2BOrderLine`;

-- DropTable
DROP TABLE `LubBayB2BOrderPick`;

-- DropTable
DROP TABLE `LubBayB2BPayment`;

-- DropTable
DROP TABLE `LubBayB2BQuotation`;

-- DropTable
DROP TABLE `LubBayB2BQuotationLine`;
