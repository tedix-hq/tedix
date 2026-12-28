CREATE TABLE "mcp_access_token_revocations" (
	"access_token_digest" text PRIMARY KEY,
	"retain_until" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "mcp_access_token_revocations_retain_until_idx" ON "mcp_access_token_revocations" ("retain_until");