-- Approved once on Work cb93bc79 (request 8cd3945a): label every conversation
-- with no recorded author as started by a person, then require the column.
-- Counted on 27 Dec 2026: 3,969 rows, none with a provable author. The default
-- is set first so no insert can leave an empty value behind the update.
ALTER TABLE "kernel_conversations" ALTER COLUMN "origin" SET DEFAULT 'human';--> statement-breakpoint
UPDATE "kernel_conversations" SET "origin" = 'human' WHERE "origin" IS NULL;--> statement-breakpoint
ALTER TABLE "kernel_conversations" ALTER COLUMN "origin" SET NOT NULL;
