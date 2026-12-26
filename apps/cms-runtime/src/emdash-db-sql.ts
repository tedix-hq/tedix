import type {
	BillingReadPosition,
	BillingReadSlice,
} from "@tedix/api-contract/utils/billing-read-counts";
import type {
	CollectionDeletionGuardInput,
	CollectionDeletionGuardResult,
} from "emdash";
import type { CmsSiteRestoreIdentity } from "./cms-site-restore-receipt";
import type { CmsSiteDrillDigestProof } from "./emdash-site-drill-identity";
import type { CmsRestoreFenceIdentity } from "./tenant-restore-permit-queries";

export interface DoQueryResult {
	rows: Record<string, unknown>[];
	changes?: number;
	bookmark?: string;
}

export interface DoQueryStatement {
	sql: string;
	params?: unknown[];
}

export interface EmDashDBStub {
	billingReadCounts(from?: BillingReadPosition): Promise<BillingReadSlice>;
	captureThemePreviewSnapshot(
		identity: CmsRestoreFenceIdentity,
	): Promise<DoQueryStatement[]>;
	initializeThemePreviewDatabase(
		name: string,
		statements: DoQueryStatement[],
	): Promise<void>;
	themePreviewDatabaseInitialized(name: string): Promise<boolean>;
	touchThemePreviewDatabase(name: string, expiresAt: number): Promise<void>;
	deleteThemePreviewDatabase(name: string): Promise<void>;
	closeCmsSiteRestoreFence(input: CmsSiteRestoreIdentity): Promise<boolean>;
	executeCollectionDeletionGuardWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		input: CollectionDeletionGuardInput,
	): Promise<CollectionDeletionGuardResult>;
	runWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		run: () => Promise<void>,
	): Promise<void>;
	queryWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		sql: string,
		params?: unknown[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult>;
	batchQueryWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		statements: DoQueryStatement[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult[]>;
	deleteTenantData(): Promise<void>;
	restoreTenantDataAt(timestamp: number): Promise<void>;
	captureRecoveryBookmark(): Promise<string | null>;
	readSiteDrillProof(): Promise<CmsSiteDrillDigestProof>;
	executeCollectionDeletionGuard(
		input: CollectionDeletionGuardInput,
	): Promise<CollectionDeletionGuardResult>;
	query(
		sql: string,
		params?: unknown[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult>;
	batchQuery(
		statements: DoQueryStatement[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult[]>;
}

export const PLAIN_SELECT_PATTERN = /^\s*select\b/i;
const WRITE_TARGET_PATTERN =
	/\b(?:insert(?: or [a-z]+)? into|(?<!do )update(?: or [a-z]+)?|delete from) ([a-z_][a-z0-9_]*)/g;
/** Emdash tables that hold scheduler, lock, log, auth, transfer, and media
 * usage index state. Writing them never changes a rendered public page. */
const PAGE_CACHE_BOOKKEEPING_TABLES = new Set([
	"_emdash_404_log",
	"_emdash_api_tokens",
	"_emdash_authorization_codes",
	"_emdash_cron_tasks",
	"_emdash_device_codes",
	"_emdash_entry_locks",
	"_emdash_media_upload_attempts",
	"_emdash_media_usage",
	"_emdash_media_usage_activation",
	"_emdash_media_usage_cleanup",
	"_emdash_media_usage_cleanup_fence",
	"_emdash_media_usage_collection_deletions",
	"_emdash_media_usage_generation_writes",
	"_emdash_media_usage_index_status",
	"_emdash_media_usage_reconciliations",
	"_emdash_media_usage_sources",
	"_emdash_media_usage_work",
	"_emdash_migrations",
	"_emdash_oauth_clients",
	"_emdash_oauth_tokens",
	"_emdash_rate_limits",
	"_emdash_redirect_write_lock",
	"_emdash_revision_prune_queue",
	"_emdash_transfer_approvals",
	"_emdash_transfer_identity_map",
	"_emdash_transfer_media_blobs",
	"_emdash_transfer_operations",
	"_emdash_transfer_package_index",
	"_emdash_transfer_staged_files",
	"_plugin_indexes",
	"audit_logs",
	"auth_challenges",
	"auth_tokens",
]);

export function pageCacheEffect(
	storage: DurableObjectStorage,
	{ sql, params }: DoQueryStatement,
	result?: DoQueryResult,
): "read" | "bookkeeping" | "content" {
	if (sql.includes(";")) return "content";
	if (PLAIN_SELECT_PATTERN.test(sql)) return "read";
	const normalized = sql
		.replaceAll('"', "")
		.replaceAll("`", "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
	const targets = Array.from(
		normalized.matchAll(WRITE_TARGET_PATTERN),
		(match) => match[1]!,
	);
	if (targets.length === 0) {
		if (normalized.startsWith("with ")) return "read";
		// Plugin storage indexes do not alter public content.
		return /^create (?:unique )?index if not exists u?idx_plugin_[a-z0-9_-]+ on _plugin_storage\s*\(/.test(
			normalized,
		) || /^drop index if exists u?idx_plugin_[a-z0-9_-]+$/.test(normalized)
			? "bookkeeping"
			: "content";
	}
	// changes() excludes trigger writes, including INSTEAD OF triggers on
	// views. Unknown SQL and failed batches invalidate.
	if (
		result?.changes === 0 &&
		storage.sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND lower(tbl_name) = ? LIMIT 1",
				targets[0],
			)
			.toArray().length === 0
	)
		return "bookkeeping";
	if (targets.every((table) => PAGE_CACHE_BOOKKEEPING_TABLES.has(table)))
		return "bookkeeping";
	if (
		params?.length === 5 &&
		params[0] === "system:scheduler:last_completed_at" &&
		normalized ===
			"insert into options (name, value, revision) values (?, ?, ?) on conflict (name) do update set value = ?, revision = ?"
	)
		return "bookkeeping";
	return "content";
}

const TENANT_DB_PRIMARY_TABLE_PATTERN =
	/\b(?:from|join|into|update)\s+["`]?([a-z_][a-z0-9_]*)["`]?/i;

// Diagnostic query classification. Emit only fixed categories, never a
// tenant-authored table name, SQL text, or bound values.
export function tenantDbQueryFamily(sql: string): string {
	const table = TENANT_DB_PRIMARY_TABLE_PATTERN.exec(sql)?.[1]?.toLowerCase();
	switch (table) {
		case "_emdash_menus":
		case "_emdash_menu_items":
			return "menus";
		case "_emdash_widget_areas":
		case "_emdash_widgets":
			return "widgets";
		case "_emdash_taxonomy_defs":
		case "taxonomies":
		case "content_taxonomies":
			return "taxonomy";
		case "options":
			return "options";
		case "content":
			return "content";
		case "media":
			return "media";
		default:
			return "other";
	}
}
