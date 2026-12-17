-- A day the site has not published by the next day publishes itself; nobody acted.
ALTER TABLE `LubBayDayEvent` MODIFY `action` ENUM('published', 'forcePublished', 'autoPublished', 'approved', 'returned') NOT NULL;
ALTER TABLE `LubBayDayEvent` MODIFY `userId` VARCHAR(191) NULL;
