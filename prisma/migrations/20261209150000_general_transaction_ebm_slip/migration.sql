-- The EBM (tax) receipt number of a sale. The old system kept one on a quarter
-- of its fuel sales (tbl_transaction.ebm_slip_no); nullable, so nothing else changes.
ALTER TABLE `GeneralTransaction` ADD COLUMN `ebmSlipNo` VARCHAR(191) NULL;
