CREATE TABLE "identity_routing_cache_keys" (
	"organization_id" text,
	"key" text,
	"expires_at" text NOT NULL,
	CONSTRAINT "identity_routing_cache_keys_pkey" PRIMARY KEY("organization_id","key")
);
--> statement-breakpoint
CREATE TABLE "organization_storage_deletions" (
	"organization_id" text PRIMARY KEY,
	"operation_id" text NOT NULL,
	"started_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization_storage_receipts" (
	"organization_id" text,
	"source" text,
	"target" text,
	"completed_at" text NOT NULL,
	CONSTRAINT "organization_storage_receipts_pkey" PRIMARY KEY("organization_id","source","target")
);
--> statement-breakpoint
CREATE TABLE "organization_storage_writes" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "organization_storage_writes_org_idx" ON "organization_storage_writes" ("organization_id");