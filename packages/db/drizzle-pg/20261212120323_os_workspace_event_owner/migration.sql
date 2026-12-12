ALTER TABLE "os_workspace_events" ADD COLUMN "organization_id" text;--> statement-breakpoint
CREATE INDEX "os_workspace_events_org_workspace_seq_idx" ON "os_workspace_events" ("organization_id","workspace_id","seq");--> statement-breakpoint
-- Backfill only hints whose workspace still exists, from that workspace's
-- owner. Orphans keep a null owner, are never read, and age out under the
-- 24-hour retention.
UPDATE os_workspace_events
SET organization_id = (
  SELECT os_workspaces.organization_id
  FROM os_workspaces
  WHERE os_workspaces.id = os_workspace_events.workspace_id
)
WHERE organization_id IS NULL
  AND EXISTS (
    SELECT 1
    FROM os_workspaces
    WHERE os_workspaces.id = os_workspace_events.workspace_id
  );
