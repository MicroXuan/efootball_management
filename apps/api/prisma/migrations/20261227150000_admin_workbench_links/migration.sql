-- Shortcut visibility only. Does not create an administrator or a login session.
CREATE TABLE `admin_workbench_links` (
    `admin_id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `admin_workbench_links_user_unique`(`user_id`),
    PRIMARY KEY (`admin_id`),
    CONSTRAINT `admin_workbench_links_admin_id_fkey` FOREIGN KEY (`admin_id`) REFERENCES `admin_accounts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `admin_workbench_links_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
