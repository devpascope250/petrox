-- AlterTable
ALTER TABLE `User` MODIFY `position` ENUM('superAdmin', 'siteManager', 'clientAdmin', 'clientUser', 'others', 'headOffice') NOT NULL DEFAULT 'siteManager';

