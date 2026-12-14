-- Join requests: a group manager adds a new user, who joins the group automatically once an admin approves the account.

-- AlterTable
ALTER TABLE `invitations` ADD COLUMN `auto_join` BOOLEAN NOT NULL DEFAULT false;
