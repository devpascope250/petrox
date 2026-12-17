-- The acting user is now optional (null for the system), so its link sets null like every optional one.
ALTER TABLE `LubBayDayEvent` DROP FOREIGN KEY `LubBayDayEvent_userId_fkey`;
ALTER TABLE `LubBayDayEvent` ADD CONSTRAINT `LubBayDayEvent_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
