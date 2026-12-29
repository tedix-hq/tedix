CREATE TABLE "work_comment_mentions" (
	"comment_id" text,
	"org_id" text NOT NULL,
	"user_id" text,
	"created_at" text NOT NULL,
	"read_at" text,
	CONSTRAINT "work_comment_mentions_pkey" PRIMARY KEY("comment_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "idx_work_comment_mentions_unread" ON "work_comment_mentions" ("org_id","user_id","created_at" DESC NULLS LAST,"comment_id" DESC NULLS LAST) WHERE "read_at" is null;--> statement-breakpoint
ALTER TABLE "work_comment_mentions" ADD CONSTRAINT "work_comment_mentions_comment_id_work_item_comments_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "work_item_comments"("id") ON DELETE CASCADE;