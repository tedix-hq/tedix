CREATE TABLE "output_comment_notices" (
	"comment_id" text,
	"organization_id" text NOT NULL,
	"user_id" text,
	"mentioned" boolean NOT NULL,
	"created_at" text NOT NULL,
	"read_at" text,
	CONSTRAINT "output_comment_notices_pkey" PRIMARY KEY("comment_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "output_comments" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"output_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"author_type" text NOT NULL,
	"author_id" text NOT NULL,
	"through_agent" boolean DEFAULT false NOT NULL,
	"body" text NOT NULL,
	"created_at" text NOT NULL,
	"anchor" jsonb,
	"anchor_revision" bigint DEFAULT 0 NOT NULL,
	"present" boolean DEFAULT true NOT NULL,
	"resolved_at" text,
	"resolved_by_type" text,
	"resolved_by_id" text
);
--> statement-breakpoint
CREATE INDEX "output_comment_notices_unread_idx" ON "output_comment_notices" ("organization_id","user_id","created_at" DESC NULLS LAST,"comment_id" DESC NULLS LAST) WHERE "read_at" is null;--> statement-breakpoint
CREATE INDEX "output_comments_output_idx" ON "output_comments" ("organization_id","output_id","created_at","id");--> statement-breakpoint
ALTER TABLE "output_comment_notices" ADD CONSTRAINT "output_comment_notices_comment_id_output_comments_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "output_comments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "output_comments" ADD CONSTRAINT "output_comments_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;