-- AlterTable
ALTER TABLE `RefreshToken` ADD COLUMN `impersonationId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `ImpersonationSession` (
    `id` VARCHAR(191) NOT NULL,
    `adminId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `endedAt` DATETIME(3) NULL,

    INDEX `ImpersonationSession_adminId_startedAt_idx`(`adminId`, `startedAt`),
    INDEX `ImpersonationSession_userId_startedAt_idx`(`userId`, `startedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ImpersonationAction` (
    `id` VARCHAR(191) NOT NULL,
    `sessionId` VARCHAR(191) NOT NULL,
    `method` VARCHAR(10) NOT NULL,
    `path` VARCHAR(500) NOT NULL,
    `statusCode` INTEGER NOT NULL,
    `at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ImpersonationAction_sessionId_at_idx`(`sessionId`, `at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `RefreshToken_impersonationId_idx` ON `RefreshToken`(`impersonationId`);

-- AddForeignKey
ALTER TABLE `RefreshToken` ADD CONSTRAINT `RefreshToken_impersonationId_fkey` FOREIGN KEY (`impersonationId`) REFERENCES `ImpersonationSession`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ImpersonationSession` ADD CONSTRAINT `ImpersonationSession_adminId_fkey` FOREIGN KEY (`adminId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ImpersonationSession` ADD CONSTRAINT `ImpersonationSession_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ImpersonationAction` ADD CONSTRAINT `ImpersonationAction_sessionId_fkey` FOREIGN KEY (`sessionId`) REFERENCES `ImpersonationSession`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

