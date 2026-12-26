import type { BillingReadPosition } from "@tedix/api-contract/utils/billing-read-counts";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { EmDashDBStub } from "./emdash-db";
import type { Env } from "./env";
import {
	DATABASE_CONTENT_ROWS_ADMIN_PATH,
	DATABASE_SCHEMA_DIAGNOSTIC_PATH,
	DATABASE_STORAGE_ADMIN_PATH,
	errorResponse,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";

/** Read content tables straight from tenant storage, for a site whose bundle
 * cannot serve its own export. Without `table` it counts the rows of every
 * table; with one it returns a page of that content table's rows. */
export async function databaseContentRowsAdminResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_CONTENT_ROWS_ADMIN_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	}
	if (request.method !== "GET") {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET" } },
		);
	}
	try {
		const stub = durableObjectStubByName(
			env.DB_DO,
			env,
			slug,
		) as unknown as EmDashDBStub;
		if (url.searchParams.get("count") === "billing-reads") {
			const from = url.searchParams.get("from");
			return jsonResponse({
				ok: true,
				slug,
				...(await stub.billingReadCounts(
					from ? (JSON.parse(from) as BillingReadPosition) : undefined,
				)),
			});
		}
		// Every table is counted; rows are returned only for content tables, never
		// for users, sessions or credentials.
		const all = (
			await stub.query(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
			)
		).rows.map((row) => String(row.name));
		const tables = all.filter(
			(name) =>
				name.startsWith("ec_") ||
				[
					"taxonomies",
					"content_taxonomies",
					"media",
					"revisions",
					"_emdash_collections",
					"_emdash_fields",
				].includes(name),
		);
		const table = url.searchParams.get("table");
		if (!table) {
			const counts: Record<string, number> = {};
			for (const name of all)
				counts[name] = Number(
					(await stub.query(`SELECT count(*) AS n FROM "${name}"`)).rows[0]?.n,
				);
			return jsonResponse({ ok: true, slug, tables: counts });
		}
		// Only a name read back from sqlite_master is interpolated.
		if (!tables.includes(table))
			return jsonResponse(
				{ ok: false, error: "unknown content table" },
				{ status: 404 },
			);
		const limit = Math.min(
			Math.max(Number(url.searchParams.get("limit")) || 10, 1),
			50,
		);
		const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
		const { rows } = await stub.query(
			`SELECT * FROM "${table}" ORDER BY rowid LIMIT ? OFFSET ?`,
			[limit, offset],
		);
		return jsonResponse({ ok: true, slug, table, offset, rows });
	} catch (error) {
		return errorResponse(502, "cms_content_rows_failed", error);
	}
}

/** Inspect tenant SQLite storage without importing D1 or requiring an active site. */
export async function databaseStorageAdminResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_STORAGE_ADMIN_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	}
	if (request.method !== "GET") {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET" } },
		);
	}
	try {
		const stub = durableObjectStubByName(
			env.DB_DO,
			env,
			slug,
		) as unknown as EmDashDBStub;
		const result = await stub.query(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ec_%' LIMIT 1",
		);
		return jsonResponse({
			ok: true,
			slug,
			storageState: result.rows.length > 0 ? "present" : "missing",
		});
	} catch (error) {
		return errorResponse(502, "cms_storage_query_failed", error);
	}
}

export async function databaseSchemaDiagnosticResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_SCHEMA_DIAGNOSTIC_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	}
	if (request.method !== "GET") {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET" } },
		);
	}
	try {
		const stub = durableObjectStubByName(
			env.DB_DO,
			env,
			slug,
		) as unknown as EmDashDBStub;
		const [
			columns,
			fields,
			blockVersions,
			activation,
			coverage,
			coverageColumns,
		] = await Promise.all([
			stub.query("PRAGMA table_info(ec_pages)"),
			stub.query(
				"SELECT field.slug FROM _emdash_fields AS field JOIN _emdash_collections AS collection ON collection.id = field.collection_id WHERE collection.slug = ? AND field.slug = ?",
				["pages", "content"],
			),
			stub.query(
				"SELECT COUNT(*) AS total FROM _emdash_block_types AS block JOIN _emdash_block_type_versions AS version ON version.block_type_id = block.id AND version.version = block.current_version WHERE block.slug LIKE 'marketing_%'",
			),
			stub.query(
				"SELECT state FROM _emdash_media_usage_activation WHERE task_key = ?",
				["incremental_capture"],
			),
			stub.query(
				"SELECT status.capture_state, status.status, status.change_epoch, status.last_error_code, CASE WHEN status.collection_id = collection.id THEN 1 ELSE 0 END AS collection_matches FROM _emdash_media_usage_index_status AS status LEFT JOIN _emdash_collections AS collection ON collection.slug = status.scope_key WHERE status.adapter_id = ? AND status.scope_type = ? AND status.scope_key = ?",
				["content-media", "collection", "pages"],
			),
			stub.query("PRAGMA table_info(_emdash_media_usage_index_status)"),
		]);
		const coverageColumnNames = new Set(
			coverageColumns.rows.map((row) => row.name),
		);
		return jsonResponse({
			ok: true,
			slug,
			pagesTablePresent: columns.rows.length > 0,
			contentColumnPresent: columns.rows.some((row) => row.name === "content"),
			contentFieldPresent: fields.rows.length > 0,
			activeMarketingBlockVersionCount: Number(
				blockVersions.rows[0]?.total ?? 0,
			),
			mediaUsageActivationState: activation.rows[0]?.state ?? null,
			pagesMediaUsageCaptureState: coverage.rows[0]?.capture_state ?? null,
			pagesMediaUsageIndexStatus: coverage.rows[0]?.status ?? null,
			pagesMediaUsageChangeEpoch: coverage.rows[0]?.change_epoch ?? null,
			pagesMediaUsageLastErrorCode: coverage.rows[0]?.last_error_code ?? null,
			pagesMediaUsageCollectionMatches:
				coverage.rows[0]?.collection_matches === 1,
			pagesMediaUsageIndexColumnsPresent: [
				"change_epoch",
				"reconciliation_required",
				"updated_at",
			].every((name) => coverageColumnNames.has(name)),
		});
	} catch (error) {
		return errorResponse(502, "cms_schema_diagnostic_failed", error);
	}
}
