import {
	apiData,
	cmsApiBaseUrl,
	type CmsProxyContext,
	type ToolResult,
} from "./cms-proxy-runtime";
import { buildCmsAuthHeaderCandidates } from "./cms-proxy-auth";
import { pluginList } from "./cms-proxy-plugin-status";
import { callCmsRest } from "./cms-proxy-rest";
import { listTenantMcpTools } from "./cms-proxy-tenant-mcp";
import { getCmsSiteDeployment } from "./storage";
import { unwrapCmsToolResult } from "./tool-result";
import { asRecord } from "@tedix/api-contract/utils/is-record";

const unwrapInspectionResult = (result: ToolResult): unknown =>
	unwrapCmsToolResult(result, "CMS proxy inspection");

function recordsFromEnvelope(
	value: unknown,
	key = "items",
): Array<Record<string, unknown>> {
	const items = asRecord(asRecord(value)?.data)?.[key];
	return Array.isArray(items)
		? items.filter(
				(item): item is Record<string, unknown> =>
					item !== null && typeof item === "object" && !Array.isArray(item),
			)
		: [];
}

function pickString(
	value: Record<string, unknown> | null | undefined,
	...keys: string[]
): string | undefined {
	if (!value) return undefined;
	for (const key of keys) {
		const candidate = value[key];
		if (typeof candidate === "string" && candidate.length > 0) return candidate;
	}
	return undefined;
}

function summarizeCollection(
	collection: Record<string, unknown>,
	maxFields: number,
): Record<string, unknown> {
	const fields = Array.isArray(collection.fields)
		? collection.fields
				.filter(
					(field): field is Record<string, unknown> =>
						field !== null &&
						typeof field === "object" &&
						!Array.isArray(field),
				)
				.slice(0, maxFields)
				.map((field) => ({
					slug: field.slug,
					label: field.label,
					type: field.type,
					required: field.required,
					translatable: field.translatable,
					searchable: field.searchable,
				}))
		: null;
	return {
		slug: collection.slug,
		label: collection.label,
		description: collection.description,
		supports: collection.supports,
		hasSeo: collection.hasSeo,
		urlPattern: collection.urlPattern,
		fieldCount: Array.isArray(collection.fields)
			? collection.fields.length
			: null,
		fields,
	};
}

function summarizeMenu(menu: Record<string, unknown>): Record<string, unknown> {
	return {
		name: menu.name,
		label: menu.label,
		locale: menu.locale,
		itemCount: Array.isArray(menu.items) ? menu.items.length : menu.itemCount,
		items: Array.isArray(menu.items)
			? menu.items.slice(0, 12).map((item) => {
					const record = asRecord(item);
					return {
						label: record?.label,
						type: record?.type,
						url: record?.customUrl ?? record?.url,
						children: Array.isArray(record?.children)
							? record.children.length
							: undefined,
					};
				})
			: undefined,
	};
}

function summarizeContentItem(
	item: Record<string, unknown>,
): Record<string, unknown> {
	const data = asRecord(item.data);
	return {
		id: item.id,
		slug: item.slug,
		status: item.status,
		locale: item.locale,
		title: pickString(data, "title", "name"),
		publishedAt: item.publishedAt,
		scheduledAt: item.scheduledAt,
		updatedAt: item.updatedAt,
		version: item.version,
		liveRevisionId: item.liveRevisionId,
		draftRevisionId: item.draftRevisionId,
	};
}

function summarizeSettings(value: unknown): Record<string, unknown> {
	const settings = apiData(value) ?? asRecord(value) ?? {};
	const social = asRecord(settings.social);
	return {
		title: settings.title,
		tagline: settings.tagline,
		description: settings.description,
		siteUrl: settings.siteUrl ?? settings.url,
		logo: settings.logo,
		social:
			social && Object.keys(social).length > 0
				? Object.fromEntries(
						Object.entries(social).filter(
							([, v]) => typeof v === "string" && v.length > 0,
						),
					)
				: undefined,
	};
}

function cmsMediaRuntimeSummary(): Record<string, unknown> {
	return {
		emdashResponsiveMedia: "source_supported",
		imageService: "unverified",
		responsiveSrcsetStatus: "unverified",
		activeBundleInspection: "not_performed",
		validator: "bun run cms:responsive-media:validate -- --json",
		reason:
			"The source validator checks the starter, snapshot, and parent Images route. This overview does not inspect the immutable active tenant bundle or prove transformed image variants; inspect the compiled bundle and live image responses before claiming responsive media is active.",
	};
}

function cmsDatabaseRuntimeSummary(): Record<string, unknown> {
	return {
		emdashDurableObjects: "source_configured",
		currentBackend: "durableObjects",
		tenantAdapter:
			'durableObjects({ binding: "DB_DO", name: process.env.ORG_SLUG, session: "auto" })',
		parentRuntimeBinding:
			"Serializable EmDashDB Durable Object SQLite query/batch RPC stub injected into each Worker Loader isolate as DB_DO",
		durableObjectsStatus: "not_inspected",
		validator: "bun run cms:database-architecture:validate -- --json",
		reason:
			"The current Tedix template and parent runtime configure durableObjects() SQLite. This overview does not inspect the active tenant bundle or validate its database adapter; source configuration alone is not live execution proof.",
	};
}

function errorText(result: ToolResult): string | undefined {
	return result.isError
		? (result.content[0]?.text ?? "unknown error")
		: undefined;
}

export async function getCmsSiteOverview(
	ctx: CmsProxyContext,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const locale =
		typeof args.locale === "string" && args.locale.length > 0
			? args.locale
			: undefined;
	const includeMenus = args.includeMenus !== false;
	const includeTaxonomies = args.includeTaxonomies !== false;
	const includePlugins = args.includePlugins !== false;
	const includeRecentContent = args.includeRecentContent === true;
	const maxFieldsPerCollection =
		typeof args.maxFieldsPerCollection === "number"
			? Math.max(0, Math.min(50, Math.trunc(args.maxFieldsPerCollection)))
			: 16;
	const recentLimit =
		typeof args.recentLimit === "number"
			? Math.max(1, Math.min(20, Math.trunc(args.recentLimit)))
			: 5;

	const [
		schemaResult,
		settingsResult,
		menusResult,
		taxonomiesResult,
		pluginsResult,
		siteDeploymentResult,
		blockTypesResult,
		nativeToolsResult,
	] = await Promise.all([
		callCmsRest(ctx, "schema_list_collections", {}),
		callCmsRest(ctx, "settings_get", {}),
		includeMenus ? callCmsRest(ctx, "menu_list", { locale }) : null,
		includeTaxonomies ? callCmsRest(ctx, "taxonomy_list", {}) : null,
		includePlugins ? pluginList(ctx, {}) : null,
		ctx.db && ctx.bundlesBucket
			? getCmsSiteDeployment(ctx.db, ctx.bundlesBucket, ctx.orgSlug).then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				)
			: { value: null },
		callCmsRest(ctx, "schema_list_block_types", {}),
		listTenantMcpTools(ctx),
	]);

	if (schemaResult.isError) return schemaResult;

	const collections = recordsFromEnvelope(unwrapInspectionResult(schemaResult));
	const schemaErrors: Record<string, string> = {};
	if (maxFieldsPerCollection > 0) {
		await Promise.all(
			collections.map(async (collection) => {
				if (
					Array.isArray(collection.fields) ||
					typeof collection.slug !== "string"
				)
					return;
				const result = await callCmsRest(ctx, "schema_get_collection", {
					slug: collection.slug,
				});
				const schema = result.isError
					? null
					: asRecord(apiData(unwrapInspectionResult(result))?.item);
				if (!Array.isArray(schema?.fields)) {
					schemaErrors[collection.slug] =
						errorText(result) ?? "Collection schema did not return fields";
					return;
				}
				collection.fields = schema.fields;
			}),
		);
	}
	const selectedCollections = Array.isArray(args.collections)
		? args.collections.filter(
				(value): value is string =>
					typeof value === "string" && value.length > 0,
			)
		: collections
				.map((collection) => String(collection.slug ?? ""))
				.filter((slug) => slug === "posts" || slug === "pages")
				.slice(0, 2);

	const recentContent: Record<string, unknown[]> = {};
	const recentErrors: Record<string, string> = {};
	if (includeRecentContent) {
		await Promise.all(
			selectedCollections.map(async (collection) => {
				const result = await callCmsRest(ctx, "content_list", {
					collection,
					locale,
					limit: recentLimit,
					orderBy: "updatedAt",
					order: "desc",
				});
				if (result.isError) {
					recentErrors[collection] =
						result.content[0]?.text ?? "content_list failed";
					return;
				}
				recentContent[collection] = recordsFromEnvelope(
					unwrapInspectionResult(result),
				).map(summarizeContentItem);
			}),
		);
	}

	const pluginSummary = pluginsResult?.isError
		? undefined
		: apiData(unwrapInspectionResult(pluginsResult ?? { content: [] }))
				?.summary;
	const siteDeployment =
		"value" in siteDeploymentResult ? siteDeploymentResult.value : null;

	const payload = {
		orgSlug: ctx.orgSlug,
		environment: ctx.environment,
		site: {
			templateSlug: siteDeployment?.templateSlug ?? null,
			publicUrl: siteDeployment?.publicUrl ?? null,
			activeBundleVersion: siteDeployment?.activeBundleVersion ?? null,
			sourceRevision: siteDeployment?.sourceRevision ?? null,
		},
		urls: {
			tenant: cmsApiBaseUrl(ctx).replace(/\/_emdash\/api$/, ""),
			admin: cmsApiBaseUrl(ctx).replace(/\/api$/, "/admin"),
			nativeMcp: `${cmsApiBaseUrl(ctx)}/mcp`,
			canonicalPublic: siteDeployment?.publicUrl ?? null,
			preview: { status: "not_requested", requiresSignedContentPreview: true },
		},
		revisions: {
			bundleVersion: siteDeployment?.activeBundleVersion ?? null,
			themeSource: siteDeployment?.sourceRevision ?? null,
			content:
				"Read content_get data._rev before a write; recent list versions are not mutation preconditions.",
			schema:
				"Definitions observed in this request; no schema revision token supplied by the native API.",
		},
		capabilities: {
			observedAt: new Date().toISOString(),
			blockSchema: blockTypesResult.isError
				? { status: "unavailable", error: errorText(blockTypesResult) }
				: {
						status: "observed",
						types: recordsFromEnvelope(
							unwrapInspectionResult(blockTypesResult),
						),
					},
			nativeTools: nativeToolsResult.isError
				? { status: "not_inspected", reason: errorText(nativeToolsResult) }
				: {
						status: "observed",
						authorization:
							"Tool metadata describes installed support; individual execution remains subject to caller scopes and native authorization.",
						tools:
							asRecord(unwrapInspectionResult(nativeToolsResult))?.tools ?? [],
					},
			activeBundleFeatures: "not_inspected",
		},
		locale,
		authModes: buildCmsAuthHeaderCandidates(ctx).map(
			(candidate) => candidate.source,
		),
		settings: settingsResult.isError
			? { error: errorText(settingsResult) }
			: summarizeSettings(unwrapInspectionResult(settingsResult)),
		collections: collections.map((collection) =>
			summarizeCollection(collection, maxFieldsPerCollection),
		),
		menus:
			menusResult && !menusResult.isError
				? recordsFromEnvelope(unwrapInspectionResult(menusResult)).map(
						summarizeMenu,
					)
				: undefined,
		taxonomies:
			taxonomiesResult && !taxonomiesResult.isError
				? recordsFromEnvelope(
						unwrapInspectionResult(taxonomiesResult),
						"taxonomies",
					).map((taxonomy) => ({
						name: taxonomy.name,
						label: taxonomy.label,
						hierarchical: taxonomy.hierarchical,
					}))
				: undefined,
		plugins: pluginSummary,
		databaseRuntime: cmsDatabaseRuntimeSummary(),
		mediaRuntime: cmsMediaRuntimeSummary(),
		recentContent: includeRecentContent ? recentContent : undefined,
		errors: {
			...("error" in siteDeploymentResult
				? { siteDeployment: String(siteDeploymentResult.error) }
				: {}),
			...(Object.keys(schemaErrors).length > 0
				? { schemas: schemaErrors }
				: {}),
			...(settingsResult.isError
				? { settings: errorText(settingsResult) }
				: {}),
			...(menusResult?.isError ? { menus: errorText(menusResult) } : {}),
			...(taxonomiesResult?.isError
				? { taxonomies: errorText(taxonomiesResult) }
				: {}),
			...(pluginsResult?.isError ? { plugins: errorText(pluginsResult) } : {}),
			...recentErrors,
		},
		operatorHints: [
			"The active bundle source revision identifies deployed theme code.",
			"Use schema_get_collection before content_create/content_update so field types match the live Emdash schema.",
			"Pass locale on multi-locale tenants when using slugs for publish, schedule, delete, compare, or discard-draft.",
			"Create drafts first; publish only after review. Use content_schedule for future publication.",
			"Use media_to_field_value before assigning uploaded or provider media to image/file fields.",
			"Run cms:database-architecture:validate after CMS runtime or Emdash adapter changes; durableObjects() is live only when the template, Worker Loader env, EmDashDB binding, and migrations all validate together.",
			"Run cms:responsive-media:validate for the source path, then inspect the active bundle and live image responses before claiming responsive srcsets for this tenant.",
			"After plugin lifecycle changes, run route smoke plus draft-write smoke before customer-visible publication.",
		],
	};

	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		structuredContent: payload,
	} as ToolResult;
}
