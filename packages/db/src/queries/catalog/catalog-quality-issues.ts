import {
	and,
	asc,
	eq,
	isNotNull,
	isNull,
	notExists,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { catalogTables } from "./catalog-tables";

export type RunCatalogIntegrityOptions = {
	apply?: boolean;
	limit?: number;
	catalogAppId?: string;
	staleLastSeenDays?: number;
};

export type CatalogQualityIssueCode =
	| "missing_name"
	| "missing_slug"
	| "missing_logo"
	| "missing_description"
	| "weak_description"
	| "asset_backfill_candidate"
	| "missing_source_id"
	| "tenant_proxy_or_internal_leakage"
	| "duplicateish_slug"
	| "stale_last_seen";

export type CatalogQualityIssue = {
	code: CatalogQualityIssueCode;
	severity: "error" | "warning";
	count: number;
	summary: string;
	catalogAppId: string | null;
	catalogAppName: string | null;
	catalogAppSlug: string | null;
	details?: Record<string, string | number | boolean | null | string[]>;
};

export type CatalogQualityReport = {
	checkedAt: string;
	catalogAppId: string | null;
	staleLastSeenDays: number;
	issueCount: number;
	errorCount: number;
	warningCount: number;
	issues: CatalogQualityIssue[];
	summary: string;
};

type CatalogQualityAppRow = {
	id: string;
	name: string | null;
	slug: string | null;
	toolSource: string;
};

type CatalogQualityCountRow = CatalogQualityAppRow & {
	count: number;
};

type DuplicateSlugRow = {
	normalizedSlug: string;
	count: number;
	catalogAppIds: string;
	names: string;
	slugs: string;
};

export const QUALITY_ISSUE_LIMIT = 200;
export const DEFAULT_STALE_LAST_SEEN_DAYS = 14;
const MIN_PUBLIC_DESCRIPTION_LENGTH = 80;

const catalogQualityFields = (
	appCatalog: ReturnType<typeof catalogTables>["appCatalog"],
) => ({
	id: appCatalog.id,
	name: appCatalog.name,
	slug: appCatalog.slug,
	toolSource: appCatalog.toolSource,
});

/** `(?1 IS NULL OR column = ?1)`: only a supplied catalog app ID narrows. */
export function scopedToCatalogApp(
	column: AnySQLiteColumn,
	catalogAppId: string | undefined,
) {
	return catalogAppId === undefined || catalogAppId === null
		? undefined
		: eq(column, catalogAppId);
}

const blankText = (column: AnySQLiteColumn) =>
	or(isNull(column), sql`trim(${column}) = ''`);

function isTedixHostedCatalogAsset(url: string | null | undefined): boolean {
	if (!url) return false;
	return /\/app_catalog\//.test(url) || /\/app_catalog%2F/.test(url);
}

function isLogoBackfillCandidate(
	url: string | null | undefined,
	status?: string | null,
): boolean {
	if (
		status === "fallback_favicon" ||
		status === "fetch_failed" ||
		status === "missing" ||
		status === "invalid"
	) {
		return true;
	}
	if (!url?.trim()) return true;
	const trimmed = url.trim();
	if (/^data:image\//i.test(trimmed)) return true;
	if (trimmed.startsWith("connectors://")) return true;
	if (trimmed.includes("google.com/s2/favicons")) return true;
	if (!/^https?:\/\//i.test(trimmed)) return true;
	return !isTedixHostedCatalogAsset(trimmed);
}

function normalizeCount(value: unknown): number {
	return typeof value === "number" ? value : Number(value ?? 0);
}

function qualityIssue(
	row: CatalogQualityAppRow,
	code: CatalogQualityIssueCode,
	severity: CatalogQualityIssue["severity"],
	count: number,
	summary: string,
	details?: CatalogQualityIssue["details"],
): CatalogQualityIssue {
	return {
		code,
		severity,
		count,
		summary,
		catalogAppId: row.id,
		catalogAppName: row.name,
		catalogAppSlug: row.slug,
		...(details ? { details } : {}),
	};
}

export async function collectMissingCatalogFieldIssues(
	db: DbClient,
	options: RunCatalogIntegrityOptions,
): Promise<CatalogQualityIssue[]> {
	const { appCatalog } = catalogTables(db);
	const rows = await db
		.select({
			...catalogQualityFields(appCatalog),
			description: appCatalog.description,
			logoUrl: appCatalog.logoUrl,
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
				or(
					blankText(appCatalog.name),
					blankText(appCatalog.slug),
					blankText(appCatalog.logoUrl),
					blankText(appCatalog.description),
				),
			),
		)
		.orderBy(asc(appCatalog.name))
		.limit(QUALITY_ISSUE_LIMIT);

	const issues: CatalogQualityIssue[] = [];
	for (const row of rows) {
		const label = row.slug ?? row.name ?? row.id;
		if (!row.name?.trim()) {
			issues.push(
				qualityIssue(
					row,
					"missing_name",
					"error",
					1,
					`${label} has no usable catalog name.`,
				),
			);
		}
		if (!row.slug?.trim()) {
			issues.push(
				qualityIssue(
					row,
					"missing_slug",
					"warning",
					1,
					`${label} has no catalog slug.`,
				),
			);
		}
		if (!row.logoUrl?.trim()) {
			issues.push(
				qualityIssue(
					row,
					"missing_logo",
					"warning",
					1,
					`${label} has no catalog logo URL.`,
				),
			);
		}
		if (!row.description?.trim()) {
			issues.push(
				qualityIssue(
					row,
					"missing_description",
					"warning",
					1,
					`${label} has no catalog description.`,
				),
			);
		}
	}

	return issues;
}

export async function collectPublicPresentationIssues(
	db: DbClient,
	options: RunCatalogIntegrityOptions,
): Promise<CatalogQualityIssue[]> {
	const { appCatalog } = catalogTables(db);
	const screenshotUrl = jsonRead(db, appCatalog.richContent, ["screenshotUrl"]);
	const logoAssetStatus = jsonRead(db, appCatalog.rawData, [
		"quality",
		"logoStatus",
	]);
	const screenshotAssetStatus = jsonRead(db, appCatalog.rawData, [
		"quality",
		"screenshotStatus",
	]);
	const rows = await db
		.select({
			...catalogQualityFields(appCatalog),
			description: appCatalog.description,
			logoUrl: appCatalog.logoUrl,
			svgLogo: sql<
				string | null
			>`${jsonRead(db, appCatalog.systemHints, ["svgLogo"])}`.as("svgLogo"),
			screenshotUrl: sql<string | null>`${screenshotUrl}`.as("screenshotUrl"),
			logoAssetStatus: sql<string | null>`${logoAssetStatus}`.as(
				"logoAssetStatus",
			),
			screenshotAssetStatus: sql<string | null>`${screenshotAssetStatus}`.as(
				"screenshotAssetStatus",
			),
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
				or(
					isNull(appCatalog.description),
					sql`length(trim(${appCatalog.description})) < ${MIN_PUBLIC_DESCRIPTION_LENGTH}`,
					isNull(appCatalog.logoUrl),
					sql`trim(${appCatalog.logoUrl}) = ''`,
					sql`lower(${appCatalog.logoUrl}) LIKE 'data:image/%'`,
					sql`${appCatalog.logoUrl} LIKE 'connectors://%'`,
					sql`${appCatalog.logoUrl} LIKE '%google.com/s2/favicons%'`,
					sql`${appCatalog.logoUrl} NOT LIKE '%/app_catalog/%'`,
					sql`${logoAssetStatus} IN ('fallback_favicon', 'fetch_failed', 'missing', 'invalid')`,
					sql`${screenshotUrl} IS NULL`,
					sql`trim(${screenshotUrl}) = ''`,
					sql`${screenshotAssetStatus} IN ('missing', 'partial', 'fetch_failed', 'invalid')`,
				),
			),
		)
		.orderBy(asc(appCatalog.name))
		.limit(QUALITY_ISSUE_LIMIT);

	const issues: CatalogQualityIssue[] = [];
	for (const row of rows) {
		const label = row.slug ?? row.name ?? row.id;
		const descriptionLength = row.description?.trim().length ?? 0;
		if (
			descriptionLength > 0 &&
			descriptionLength < MIN_PUBLIC_DESCRIPTION_LENGTH
		) {
			issues.push(
				qualityIssue(
					row,
					"weak_description",
					"warning",
					1,
					`${label} has a thin public description (${descriptionLength} chars).`,
					{
						descriptionLength,
						minDescriptionLength: MIN_PUBLIC_DESCRIPTION_LENGTH,
					},
				),
			);
		}

		const logoNeedsBackfill = isLogoBackfillCandidate(
			row.logoUrl,
			row.logoAssetStatus,
		);
		const screenshotNeedsBackfill =
			!row.screenshotUrl?.trim() ||
			row.screenshotAssetStatus === "missing" ||
			row.screenshotAssetStatus === "partial" ||
			row.screenshotAssetStatus === "fetch_failed" ||
			row.screenshotAssetStatus === "invalid";
		if (logoNeedsBackfill || screenshotNeedsBackfill) {
			const targets: string[] = [];
			if (logoNeedsBackfill) targets.push("logo");
			if (screenshotNeedsBackfill) targets.push("screenshot");
			issues.push(
				qualityIssue(
					row,
					"asset_backfill_candidate",
					"warning",
					targets.length,
					`${label} should be queued for public asset normalization (${targets.join(", ")}).`,
					{
						targets,
						logoUrl: row.logoUrl,
						hasSvgLogo: Boolean(row.svgLogo),
						screenshotUrl: row.screenshotUrl,
						logoAssetStatus: row.logoAssetStatus,
						screenshotAssetStatus: row.screenshotAssetStatus,
					},
				),
			);
		}
	}

	return issues;
}

export async function collectMissingSourceIdIssues(
	db: DbClient,
	options: RunCatalogIntegrityOptions,
): Promise<CatalogQualityIssue[]> {
	const { appCatalog, appCatalogStoreListings } = catalogTables(db);
	const blankSourceRows = await db
		.select({
			...catalogQualityFields(appCatalog),
			count: sql<number>`count(*)`.as("count"),
		})
		.from(appCatalogStoreListings)
		.innerJoin(
			appCatalog,
			eq(appCatalog.id, appCatalogStoreListings.catalogAppId),
		)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
				sql`trim(${appCatalogStoreListings.sourceAppId}) = ''`,
			),
		)
		.groupBy(appCatalog.id)
		.orderBy(asc(appCatalog.name))
		.limit(QUALITY_ISSUE_LIMIT);

	const missingListingRows = await db
		.select(catalogQualityFields(appCatalog))
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
				notExists(
					db
						.select({ one: sql`1` })
						.from(appCatalogStoreListings)
						.where(eq(appCatalogStoreListings.catalogAppId, appCatalog.id)),
				),
			),
		)
		.orderBy(asc(appCatalog.name))
		.limit(QUALITY_ISSUE_LIMIT);

	return [
		...blankSourceRows.map((row) =>
			qualityIssue(
				row,
				"missing_source_id",
				"error",
				normalizeCount(row.count),
				`${row.slug ?? row.name} has ${normalizeCount(row.count)} store listing(s) with a blank sourceAppId.`,
			),
		),
		...missingListingRows.map((row) =>
			qualityIssue(
				row,
				"missing_source_id",
				"warning",
				1,
				`${row.slug ?? row.name} has no store listing source ID rows.`,
			),
		),
	];
}

export async function collectLeakageIssues(
	db: DbClient,
	options: RunCatalogIntegrityOptions,
): Promise<CatalogQualityIssue[]> {
	const { appCatalog, apps, appTools } = catalogTables(db);
	const exposedUrls = sql`lower(coalesce(${appCatalog.baseUrl}, '') || ' ' || coalesce(${appCatalog.mcpEndpointNormalized}, '') || ' ' || coalesce(${appCatalog.website}, ''))`;
	const endpointRows = await db
		.select({
			...catalogQualityFields(appCatalog),
			baseUrl: appCatalog.baseUrl,
			mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
			website: appCatalog.website,
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
				// .tedi.club stays in this detector after the staging lane was
				// retired: its job is to FIND catalog rows still pointing at dead
				// internal hosts. Dropping the pattern would hide them, not fix them.
				or(
					sql`${exposedUrls} LIKE '%.mcp.tedix.dev%'`,
					sql`${exposedUrls} LIKE '%.tedi.tedix.dev%'`,
					sql`${exposedUrls} LIKE '%.tedi.club%'`,
					sql`${exposedUrls} LIKE '%workers.dev%'`,
					sql`${exposedUrls} LIKE '%localhost%'`,
					sql`${exposedUrls} LIKE '%127.0.0.1%'`,
					sql`${exposedUrls} LIKE '%/rpc/%'`,
				),
			),
		)
		.orderBy(asc(appCatalog.name))
		.limit(QUALITY_ISSUE_LIMIT);

	const proxyToolRows = await db
		.select({
			...catalogQualityFields(appCatalog),
			appId: sql<string>`${apps.id}`.as("appId"),
			appSlug: sql<string | null>`${apps.slug}`.as("appSlug"),
			count: sql<number>`count(${appTools.id})`.as("count"),
		})
		.from(apps)
		.innerJoin(appCatalog, eq(appCatalog.id, apps.catalogAppId))
		.innerJoin(appTools, eq(appTools.appId, apps.id))
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				isNotNull(apps.sourceAppId),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
			),
		)
		.groupBy(appCatalog.id, apps.id)
		.orderBy(asc(appCatalog.name))
		.limit(QUALITY_ISSUE_LIMIT);

	const publicProxyRows = await db
		.select({
			...catalogQualityFields(appCatalog),
			appId: sql<string>`${apps.id}`.as("appId"),
			appSlug: sql<string | null>`${apps.slug}`.as("appSlug"),
		})
		.from(apps)
		.innerJoin(appCatalog, eq(appCatalog.id, apps.catalogAppId))
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				isNotNull(apps.sourceAppId),
				eq(apps.visibility, "public"),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
			),
		)
		.orderBy(asc(appCatalog.name))
		.limit(QUALITY_ISSUE_LIMIT);

	return [
		...endpointRows.map((row) =>
			qualityIssue(
				row,
				"tenant_proxy_or_internal_leakage",
				"warning",
				1,
				`${row.slug ?? row.name} exposes a Tedix/internal-looking URL in catalog metadata.`,
				{
					baseUrl: row.baseUrl,
					mcpEndpointNormalized: row.mcpEndpointNormalized,
					website: row.website,
				},
			),
		),
		...proxyToolRows.map((row) =>
			qualityIssue(
				row,
				"tenant_proxy_or_internal_leakage",
				"error",
				normalizeCount(row.count),
				`${row.appSlug ?? row.appId} is a tenant proxy app with ${normalizeCount(row.count)} direct tool row(s).`,
				{ appId: row.appId, appSlug: row.appSlug },
			),
		),
		...publicProxyRows.map((row) =>
			qualityIssue(
				row,
				"tenant_proxy_or_internal_leakage",
				"warning",
				1,
				`${row.appSlug ?? row.appId} is a tenant proxy app marked public.`,
				{ appId: row.appId, appSlug: row.appSlug },
			),
		),
	];
}

export async function collectDuplicateSlugIssues(
	db: DbClient,
	options: RunCatalogIntegrityOptions,
): Promise<CatalogQualityIssue[]> {
	const postgres = coreStore(db) === "postgres";
	const { appCatalog } = catalogTables(db);
	const concat = (expr: SQLWrapper, separator: string) =>
		postgres
			? sql`string_agg(${expr}, ${separator})`
			: sql`group_concat(${expr}, ${separator})`;
	const normalized = db.$with("normalized").as(
		db
			.select({
				id: appCatalog.id,
				name: appCatalog.name,
				slug: appCatalog.slug,
				normalizedSlug:
					sql<string>`lower(replace(replace(replace(trim(${appCatalog.slug}), '_', '-'), ' ', '-'), '.', '-'))`.as(
						"normalized_slug",
					),
			})
			.from(appCatalog)
			.where(
				and(
					eq(appCatalog.status, "ENABLED"),
					isNotNull(appCatalog.slug),
					sql`trim(${appCatalog.slug}) != ''`,
				),
			),
	);
	const catalogAppId = options.catalogAppId;
	const rows: DuplicateSlugRow[] = await db
		.with(normalized)
		.select({
			normalizedSlug: sql<string>`${normalized.normalizedSlug}`.as(
				"normalizedSlug",
			),
			count: sql<number>`count(*)`.as("count"),
			catalogAppIds: sql<string>`${concat(normalized.id, ",")}`.as(
				"catalogAppIds",
			),
			names: sql<string>`${concat(normalized.name, " | ")}`.as("names"),
			slugs: sql<string>`${concat(normalized.slug, " | ")}`.as("slugs"),
		})
		.from(normalized)
		.groupBy(normalized.normalizedSlug)
		.having(
			and(
				sql`count(*) > 1`,
				catalogAppId === undefined || catalogAppId === null
					? undefined
					: sql`sum(case when ${normalized.id} = ${catalogAppId} then 1 else 0 end) > 0`,
			),
		)
		.orderBy(sql`count(*) DESC`, asc(normalized.normalizedSlug))
		.limit(QUALITY_ISSUE_LIMIT);

	return rows.map((row) => ({
		code: "duplicateish_slug",
		severity: "warning",
		count: normalizeCount(row.count),
		summary: `${normalizeCount(row.count)} catalog apps normalize to slug "${row.normalizedSlug}".`,
		catalogAppId: null,
		catalogAppName: null,
		catalogAppSlug: row.normalizedSlug,
		details: {
			normalizedSlug: row.normalizedSlug,
			catalogAppIds: row.catalogAppIds.split(",").slice(0, 20),
			names: row.names,
			slugs: row.slugs,
		},
	}));
}

export async function collectStaleLastSeenIssues(
	db: DbClient,
	options: RunCatalogIntegrityOptions,
): Promise<CatalogQualityIssue[]> {
	const staleLastSeenDays = Math.min(
		Math.max(options.staleLastSeenDays ?? DEFAULT_STALE_LAST_SEEN_DAYS, 1),
		365,
	);
	const postgres = coreStore(db) === "postgres";
	const threshold = `-${staleLastSeenDays} days`;
	const tables = catalogTables(db);
	const surfaces = [
		{ table: tables.appCatalogMcpTools, entity: "tool" },
		{ table: tables.appCatalogMcpResources, entity: "resource" },
		{
			table: tables.appCatalogMcpResourceTemplates,
			entity: "resource_template",
		},
		{ table: tables.appCatalogMcpPrompts, entity: "prompt" },
	] as const;
	const { appCatalog } = tables;
	const issues: CatalogQualityIssue[] = [];

	for (const { table: surface, entity } of surfaces) {
		const rows = await db
			.select({
				...catalogQualityFields(appCatalog),
				count: sql<number>`count(${surface.id})`.as("count"),
				oldestLastSeenAt: sql<string | null>`min(${surface.lastSeenAt})`.as(
					"oldestLastSeenAt",
				),
				newestLastSeenAt: sql<string | null>`max(${surface.lastSeenAt})`.as(
					"newestLastSeenAt",
				),
			})
			.from(surface)
			.innerJoin(appCatalog, eq(appCatalog.id, surface.catalogAppId))
			.where(
				and(
					eq(appCatalog.status, "ENABLED"),
					isNull(surface.removedAt),
					// Match SQLite's elapsed days across daylight-saving changes.
					postgres
						? sql`${surface.lastSeenAt}::timestamptz < now() - ${staleLastSeenDays} * interval '24 hours'`
						: sql`julianday(${surface.lastSeenAt}) < julianday('now', ${threshold})`,
					scopedToCatalogApp(appCatalog.id, options.catalogAppId),
				),
			)
			.groupBy(appCatalog.id)
			.orderBy(sql`count(${surface.id}) DESC`, asc(appCatalog.name))
			.limit(QUALITY_ISSUE_LIMIT);

		for (const row of rows) {
			issues.push(
				qualityIssue(
					row,
					"stale_last_seen",
					"warning",
					normalizeCount(row.count),
					`${row.slug ?? row.name} has ${normalizeCount(row.count)} active ${entity} row(s) not seen in ${staleLastSeenDays}+ day(s).`,
					{
						entity,
						staleLastSeenDays,
						oldestLastSeenAt: row.oldestLastSeenAt,
						newestLastSeenAt: row.newestLastSeenAt,
					},
				),
			);
		}
	}

	return issues;
}
