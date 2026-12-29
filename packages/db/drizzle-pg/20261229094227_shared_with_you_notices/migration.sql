ALTER TABLE "os_share_link_invitees" ADD COLUMN "unread" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "os_workspace_collaborators" ADD COLUMN "unread" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "os_share_link_invitees_org_added_idx" ON "os_share_link_invitees" ("organization_id","added_at" DESC NULLS LAST);