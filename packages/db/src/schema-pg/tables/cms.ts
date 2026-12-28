/** Sites, CMS, docs and content sources. */
import type { CmsSiteConfig } from "../../schema/cms-sites";
import type { ContentSourceConfigJson } from "../../schema/content-sources";
import type {
	docsBuilds as d1DocsBuilds,
	docsChanges as d1DocsChanges,
	docsReleases as d1DocsReleases,
	docsSites as d1DocsSites,
} from "../../schema/docs-sites";
import { apps, organizations } from "./access";
import { sql } from "drizzle-orm";
import {
	bigint,
	foreignKey,
	index,
	jsonb,
	pgTable,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const cmsCaptureCronPauses = pgTable(
	"cms_capture_cron_pauses",
	{
		siteId: text("site_id").primaryKey(),
		slug: text("slug").notNull(),
		captureId: text("capture_id").notNull(),
		expiresAtUnix: bigint("expires_at_unix", { mode: "number" }).notNull(),
		drainedAtUnix: bigint("drained_at_unix", { mode: "number" }),
	},
	(t) => [],
);
export const cmsDeprovisionOperations = pgTable(
	"cms_deprovision_operations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		slug: text("slug").notNull(),
		authoringAppId: text("authoring_app_id"),
		status: text("status", {
			enum: ["queued", "running", "succeeded", "failed"],
		})
			.notNull()
			.default("queued"),
		stage: text("stage").notNull().default("queued"),
		deleted: jsonb("deleted")
			.$type<string[]>()
			.notNull()
			.default(sql.raw("'[]'")),
		errors: jsonb("errors")
			.$type<string[]>()
			.notNull()
			.default(sql.raw("'[]'")),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("cms_deprovision_operations_org_idx").on(t.organizationId),
		index("cms_deprovision_operations_slug_status_created_idx").on(
			t.slug,
			t.status,
			t.createdAt,
		),
		foreignKey({
			name: "cms_deprovision_operations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const cmsDomainClaims = pgTable(
	"cms_domain_claims",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		siteId: text("site_id"),
		hostname: text("hostname").notNull(),
		kind: text("kind")
			.$type<"primary" | "www_alias" | "organization">()
			.notNull()
			.default("primary"),
		verificationToken: text("verification_token").notNull(),
		providerHostnameId: text("provider_hostname_id"),
		status: text("status")
			.$type<
				| "pending"
				| "provisioning"
				| "active"
				| "removing"
				| "removing_provisioning"
			>()
			.notNull()
			.default("pending"),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("cms_domain_claims_hostname_unique").on(t.hostname),
		uniqueIndex("cms_domain_claims_provider_unique").on(t.providerHostnameId),
		index("cms_domain_claims_site_idx").on(t.organizationId, t.siteId),
		foreignKey({
			name: "cms_domain_claims_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "cms_domain_claims_site_id_cms_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [cmsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		uniqueIndex("cms_domain_claims_organization_unique")
			.on(t.organizationId)
			.where(sql`(kind = 'organization'::text)`),
		uniqueIndex("cms_domain_claims_site_pending_unique")
			.on(t.siteId)
			.where(sql`(status = 'pending'::text)`),
	],
);
export const cmsRestoreFences = pgTable(
	"cms_restore_fences",
	{
		siteId: text("site_id").primaryKey(),
		slug: text("slug").notNull(),
		generation: text("generation").notNull(),
		captureId: text("capture_id").notNull(),
		restoreEpoch: bigint("restore_epoch", { mode: "number" }),
		closedAt: text("closed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [],
);
export const cmsRestorePermits = pgTable(
	"cms_restore_permits",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		slug: text("slug").notNull(),
		restoreEpoch: bigint("restore_epoch", { mode: "number" })
			.notNull()
			.default(0),
		kind: text("kind").notNull(),
		enteredAt: text("entered_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [index("cms_restore_permits_site_slug_idx").on(t.siteId, t.slug)],
);
export const cmsSites = pgTable(
	"cms_sites",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		slug: text("slug").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<"active" | "paused" | "provisioning">()
			.notNull()
			.default("active"),
		restoreEpoch: bigint("restore_epoch", { mode: "number" })
			.notNull()
			.default(0),
		canonicalUrl: text("canonical_url").notNull(),
		customDomain: text("custom_domain").unique(),
		publicPathPrefix: text("public_path_prefix"),
		templateSlug: text("template_slug").notNull().default("tedix"),
		config: jsonb("config").$type<CmsSiteConfig>(),
		mcpAppId: text("mcp_app_id"),
		authoringAppId: text("authoring_app_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("cms_sites_slug_unique").on(t.slug),
		index("cms_sites_org_idx").on(t.organizationId),
		index("cms_sites_status_idx").on(t.status),
		index("cms_sites_mcp_app_idx").on(t.mcpAppId),
		index("cms_sites_authoring_app_idx").on(t.authoringAppId),
		foreignKey({
			name: "cms_sites_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "cms_sites_mcp_app_id_apps_id_fk",
			columns: [t.mcpAppId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "cms_sites_authoring_app_id_apps_id_fk",
			columns: [t.authoringAppId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const contentSourceDocuments = pgTable(
	"content_source_documents",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		sourceId: text("source_id"),
		canonicalUrl: text("canonical_url").notNull(),
		sourceRevision: text("source_revision").notNull(),
		visibility: text("visibility")
			.$type<"public" | "private" | "disabled">()
			.notNull(),
		objectKey: text("object_key").notNull(),
		digest: text("digest").notNull(),
		title: text("title").notNull(),
		contentType: text("content_type").notNull(),
		aiSearchItemId: text("ai_search_item_id"),
		aiSearchStatus: text("ai_search_status")
			.$type<"pending" | "completed" | "failed">()
			.notNull()
			.default("pending"),
		aiSearchError: text("ai_search_error"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_content_source_documents_app_url").on(
			t.appId,
			t.canonicalUrl,
		),
		uniqueIndex("uq_content_source_documents_app_object").on(
			t.appId,
			t.objectKey,
		),
		index("idx_content_source_documents_source_id").on(t.sourceId),
		index("idx_content_source_documents_projection").on(t.aiSearchStatus),
		foreignKey({
			name: "content_source_documents_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "content_source_documents_source_id_content_sources_id_fk",
			columns: [t.sourceId],
			foreignColumns: [contentSources.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const contentSources = pgTable(
	"content_sources",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		sourceType: text("source_type")
			.$type<"webpage" | "website" | "sitemap" | "rss" | "manual" | "pdf">()
			.notNull(),
		sourceUrl: text("source_url").notNull(),
		title: text("title"),
		lastIngestedAt: text("last_ingested_at"),
		lastIngestStatus: text("last_ingest_status")
			.$type<"pending" | "success" | "failed" | "stale">()
			.default("pending"),
		documentCount: bigint("document_count", { mode: "number" }).default(0),
		config: jsonb("config").$type<ContentSourceConfigJson>(),
		lastError: text("last_error"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_content_sources_app_id").on(t.appId),
		index("idx_content_sources_status").on(t.lastIngestStatus),
		foreignKey({
			name: "content_sources_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const docsBuilds = pgTable(
	"docs_builds",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1DocsBuilds.$inferSelect)["status"]>>()
			.notNull()
			.default("queued"),
		phase: text("phase").notNull().default("queued"),
		sourceBranch: text("source_branch"),
		sourceRevision: text("source_revision"),
		proposalId: text("proposal_id"),
		manifestKey: text("manifest_key"),
		error: text("error"),
		requestedByType: text("requested_by_type"),
		requestedById: text("requested_by_id"),
		requestedBySessionId: text("requested_by_session_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		startedAt: text("started_at"),
		finishedAt: text("finished_at"),
	},
	(t) => [
		index("docs_builds_site_created_idx").on(t.siteId, t.createdAt),
		index("docs_builds_status_idx").on(t.status),
		foreignKey({
			name: "docs_builds_site_id_docs_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [docsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const docsChanges = pgTable(
	"docs_changes",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1DocsChanges.$inferSelect)["status"]>>()
			.notNull()
			.default("proposed"),
		path: text("path").notNull(),
		message: text("message").notNull(),
		baseRevision: text("base_revision").notNull(),
		proposalBranch: text("proposal_branch").notNull(),
		proposalRevision: text("proposal_revision").notNull(),
		contentSha256: text("content_sha256").notNull(),
		previewBuildId: text("preview_build_id"),
		committedRevision: text("committed_revision"),
		proposedByType: text("proposed_by_type").notNull(),
		proposedById: text("proposed_by_id").notNull(),
		proposedBySessionId: text("proposed_by_session_id"),
		committedByType: text("committed_by_type"),
		committedById: text("committed_by_id"),
		committedBySessionId: text("committed_by_session_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		committedAt: text("committed_at"),
	},
	(t) => [
		index("docs_changes_site_created_idx").on(t.siteId, t.createdAt),
		index("docs_changes_status_idx").on(t.status),
		foreignKey({
			name: "docs_changes_site_id_docs_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [docsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const docsReleases = pgTable(
	"docs_releases",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		buildId: text("build_id").notNull(),
		previousBuildId: text("previous_build_id"),
		action: text("action")
			.$type<NonNullable<(typeof d1DocsReleases.$inferSelect)["action"]>>()
			.notNull(),
		actorType: text("actor_type").notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		releaseOrder: bigint("release_order", {
			mode: "bigint",
		}).generatedAlwaysAsIdentity(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("docs_releases_site_created_idx").on(t.siteId, t.createdAt),
		index("docs_releases_build_idx").on(t.buildId),
		foreignKey({
			name: "docs_releases_site_id_docs_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [docsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "docs_releases_build_id_docs_builds_id_fk",
			columns: [t.buildId],
			foreignColumns: [docsBuilds.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const docsSites = pgTable(
	"docs_sites",
	{
		id: text("id").primaryKey(),
		orgSlug: text("org_slug").notNull(),
		slug: text("slug").notNull(),
		title: text("title").notNull(),
		description: text("description").notNull(),
		locale: text("locale").notNull().default("en"),
		canonicalUrl: text("canonical_url").notNull(),
		sourceProvider: text("source_provider")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["sourceProvider"]>>()
			.notNull(),
		sourceAuthMode: text("source_auth_mode")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["sourceAuthMode"]>>()
			.notNull()
			.default("public"),
		githubConnection:
			text("github_connection").$type<
				NonNullable<(typeof d1DocsSites.$inferSelect)["githubConnection"]>
			>(),
		repositoryUrl: text("repository_url"),
		artifactsRepository: text("artifacts_repository"),
		branch: text("branch").notNull().default("main"),
		contentRoot: text("content_root").notNull().default("docs"),
		accessMode: text("access_mode")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["accessMode"]>>()
			.notNull()
			.default("public"),
		status: text("status")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		activeBuildId: text("active_build_id"),
		activeReleaseId: text("active_release_id"),
		latestBuildId: text("latest_build_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("docs_sites_slug_unique").on(t.slug),
		index("docs_sites_org_slug_idx").on(t.orgSlug),
		foreignKey({
			name: "docs_sites_org_slug_organizations_slug_fk",
			columns: [t.orgSlug],
			foreignColumns: [organizations.slug],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const siteReconciliationFindings = pgTable(
	"site_reconciliation_findings",
	{
		id: text("id").primaryKey(),
		runId: text("run_id").notNull(),
		organizationId: text("organization_id").notNull(),
		siteId: text("site_id").notNull(),
		siteSlug: text("site_slug").notNull(),
		siteType: text("site_type", { enum: ["cms", "docs"] }).notNull(),
		code: text("code").notNull(),
		severity: text("severity", { enum: ["warning", "error"] }).notNull(),
		detail: text("detail").notNull(),
		firstDetectedAt: text("first_detected_at").notNull(),
		lastDetectedAt: text("last_detected_at").notNull(),
		resolvedAt: text("resolved_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_site_reconciliation_findings_identity").on(
			t.organizationId,
			t.siteId,
			t.code,
			t.firstDetectedAt,
		),
		index("idx_site_reconciliation_findings_open").on(
			t.organizationId,
			t.resolvedAt,
			t.lastDetectedAt,
		),
		index("idx_site_reconciliation_findings_run").on(t.runId),
		foreignKey({
			name: "site_reconciliation_findings_run_id_site_reconciliation_runs_id",
			columns: [t.runId],
			foreignColumns: [siteReconciliationRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "site_reconciliation_findings_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const siteReconciliationRuns = pgTable(
	"site_reconciliation_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		source: text("source", { enum: ["manual", "scheduled"] }).notNull(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at").notNull(),
		sitesChecked: bigint("sites_checked", { mode: "number" }).notNull(),
		issueCount: bigint("issue_count", { mode: "number" }).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_site_reconciliation_runs_org_completed").on(
			t.organizationId,
			t.completedAt,
		),
		index("idx_site_reconciliation_runs_completed").on(t.completedAt),
		foreignKey({
			name: "site_reconciliation_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
