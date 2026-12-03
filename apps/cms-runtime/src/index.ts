import {
	cmsDb,
	cmsQueryDb,
	trackedCmsContext,
	withCmsCoreStore,
} from "./core-store";
import { TRACKED_CLOSE_DELAY_MS } from "@tedix/db/core-store/scope";
import {
	loadPoppyDiscovery,
	POPPY_DISCOVERY_PATH,
	poppyDiscoveryResponse,
} from "./poppy-discovery";
import { THEME_PREVIEW_PATH } from "@tedix/provisioning/cms-theme-candidate";
import {
	PUBLISHED_FALLBACK_ADMIN_PATH,
	publishedFallback,
	publishedFallbackSlug,
	savePublishedPage,
} from "./published-fallback";
import { serveThemePreview, cleanupThemeCandidates } from "./theme-preview";
import { themePreviewEntrypoint } from "./theme-preview-entrypoint";
export {
	ThemePreviewDatabase,
	ThemePreviewMedia,
	ThemePreviewOutbound,
	ThemePreviewSession,
} from "./theme-preview-bindings";
import { readCmsBundle, type CmsBundle } from "@tedix/provisioning/cms-bundle";
import { isCmsDeployProbe, serveCmsDeployProbe } from "./deploy-probe";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	publicAssetCacheEligible,
	publicAssetCacheRequest,
	publicAssetClientResponse,
	imageRepresentationEtag,
} from "./tenant-public-cache";
import {
	anonymousPageRequest,
	cachedTenantPage,
	matchTenantPage,
	pageCacheHit,
	publicPageRequestKey,
	usesPublicPageQueryAllowlist,
	type PageCacheIdentity,
	pageCacheEligible,
	pageCacheKey,
} from "./tenant-page-cache";
import { type PageCacheRevisions } from "./native-page-cache";
import { staticAssetResponse } from "./static-assets";
import {
	publicRestorePermitEligible,
	publicRestorePermitQueries,
} from "./public-restore-permits";
import {
	isMarketingHost,
	isMarketingContactPath,
	marketingResponse,
	redirectLegacyMarketingBlog,
} from "./marketing";
import { WorkerEntrypoint } from "cloudflare:workers";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import { serializeException } from "@tedix/worker-kit/logger";
import {
	recordDynamicWorkerLoaderFactory,
	withDynamicWorkerLoaderDiagnostics,
} from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { fixedSiteCronPauseDecision } from "./cms-site-cron-pause";
import {
	readSiteDrillIdentity,
	type CmsSiteDrillIdentity,
} from "./cms-site-restore-drill-workflow";
import {
	CmsRestoreFenceUnavailableError,
	cmsRestoreFenceResponse,
	cmsTemporarilyUnavailableResponse,
	leasedCmsRestorePermitQueries,
	type CmsRestoreFenceIdentity,
	withCmsRestoreResponsePermit,
	withSharedCmsRestorePermit,
} from "./tenant-restore-fence";
import { runScheduledTenantWithPermit } from "./scheduled-restore-permits";
import { runScheduledFanout } from "./scheduled-fanout";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import { retainTenantBundles } from "./bundle-retention";
import { r2RestHeaders } from "./r2-rest";
import type {
	CollectionDeletionGuardInput,
	CollectionDeletionGuardResult,
} from "emdash";
import { listTenantBundles } from "@tedix/db/queries/tenant-bundles";
import {
	deleteExpiredCmsBundleRetentionPermits,
	getCmsRestoreEpoch,
} from "@tedix/db/queries/cms-restore-fences";
import {
	getCmsSiteByActiveWwwAlias,
	getCmsSiteBySlug,
} from "@tedix/db/queries/cms-sites";
import {
	getActiveTenantBundle,
	listActiveTenantBundles,
} from "@tedix/db/queries/tenant-bundles";
import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import { parseTransformParams } from "emdash/media/image-endpoint";
import {
	applyContentSignal,
	applyEdgeCacheHeaders,
} from "./edge-cache-headers";
import { withCmsAgentDiscoveryLinks } from "./agent-discovery";
import { tenantAiSearchInstanceId } from "./tenant-ai-search-policy";
import { deriveTenantEmdashEncryptionKeys } from "./tenant-emdash-encryption";
import {
	resolveTenantPlatformApiUrl,
	tenantRuntimeCacheKey,
} from "./tenant-cache-key";
import {
	fetchWithTenantLoaderRecovery,
	TenantLoaderRecovery,
} from "./tenant-loader-recovery";
import {
	deriveTenantInternalAuthToken,
	rewriteTenantInternalAuthHeader,
} from "./tenant-internal-auth";
import {
	deriveTenantHumanAuthKey,
	forwardCmsHumanAssertion,
	hasAttestedCmsHumanIdentity,
} from "./tenant-human-auth";
import { protectLeadFormIp } from "./lead-ip-hash";
import {
	cmsAuthRejectionCodes,
	diagnoseCmsProductSession,
	diagnoseCmsTenantRejection,
	handleCmsSessionBroker,
	withCmsProductSession,
} from "./session-broker";
import { ensureWebMcpBridge, handleWebMcpRequest } from "./webmcp";
import {
	type DoQueryResult,
	type DoQueryStatement,
	type EmDashDBStub,
	PLAIN_SELECT_PATTERN,
	tenantDbQueryFamily,
} from "./emdash-db";
import {
	resolveSlug,
	isWwwCompanionPublicPath,
	wwwCompanionRedirect,
	type OrgInfo,
	HOT_THEME_PUBLIC_PATH,
	hotThemeCssKey,
	hotThemeManifestKey,
	publicOriginFrom,
	canonicalizeSitemapUrls,
	sitemapUsesTrailingSlash,
	patchReverseProxyHtml,
	ensureHotThemeLink,
	withLeadAttribution,
	patchReverseProxyLocation,
	normalizePublicProxyRequest,
	canonicalPublicUrl,
	shouldRedirectCmsOriginRequest,
	isSoftNotFound,
	isOriginRedirectablePath,
	originRobotsResponse,
	effectiveRequestHost,
	applyEdgeResponseHeaders,
	lookupOrg,
} from "./public-proxy";
import {
	CF_API,
	IMAGE_ENDPOINT_ROUTE,
	tenantMediaKeyFromHref,
	imageTransformResponse,
} from "./tenant-media";
import { type Env } from "./env";
import { cmsRuntimePlatformHosts } from "./platform-hosts";
import {
	DATABASE_RUNTIME_ADMIN_PATH,
	DATABASE_CONTENT_ROWS_ADMIN_PATH,
	DATABASE_DEPROVISION_ADMIN_PATH,
	DATABASE_RECOVER_ADMIN_PATH,
	DATABASE_STORAGE_ADMIN_PATH,
	DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH,
	CMS_RECOVERY_ADMIN_PATH,
	CMS_SITE_RESTORE_ADMIN_PATH,
	DATABASE_SCHEMA_DIAGNOSTIC_PATH,
	MEDIA_BUCKET_ADMIN_PATH,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";
import {
	databaseContentRowsAdminResponse,
	databaseDeprovisionAdminResponse,
	databaseRecoverAdminResponse,
	databaseStorageAdminResponse,
	databaseRecoveryBookmarkAdminResponse,
	databaseSchemaDiagnosticResponse,
	mediaBucketAdminResponse,
	type RecoveryBundleIdentity,
} from "./database-admin";
import {
	cmsRecoveryAdminResponse,
	cmsSiteRestoreAdminResponse,
} from "./recovery-admin";

/**
 * CMS Runtime Worker
 *
 * Each tenant's Astro+Emdash bundle is loaded into a per-isolate V8 sandbox
 * via the worker_loader (Dynamic Workers) binding. The EmDashDB Durable Object
 * namespace is injected as DB_DO; per-tenant R2 / KV are exposed to the
 * isolate as RPC `WorkerEntrypoint` stubs because Dynamic Workers cannot
 * accept native R2 bindings yet (see Cloudflare docs:
 *   https://developers.cloudflare.com/dynamic-workers/usage/bindings/ ).
 *
 * Routing:
 *   {slug}.cms.tedix.dev/*       (production)
 *   {slug}.cms.tedix.tech/*      (development)
 *
 * Flow:
 *   1. Extract slug from Host.
 *   2. Look up org in PLATFORM_DB (cached 5 min per isolate).
 *   3. Look up active bundle row (`tenant_bundles`) for that slug.
 *   4. Fetch main + chunked modules from R2 TENANT_BUNDLES.
 *   5. Build TenantR2 / TenantSession RPC stubs with per-tenant `props`.
 *   6. env.LOADER.get(slug, factory) → forward request to entrypoint.
 */

export { CmsOutboundProxy } from "./outbound-proxy";
export { CmsRecoveryWorkflow } from "./cms-recovery-workflow";
export { CmsPitrSelfTestWorkflow } from "./cms-pitr-self-test-workflow";
export { CmsSiteRestoreDrillWorkflow } from "./cms-site-restore-drill-workflow";
export { CmsSiteRestoreWorkflow } from "./cms-site-restore-workflow";
export { TenantAiSearch } from "./tenant-ai-search";
export {
	TenantPluginHost,
	TenantPluginKvBridge,
} from "./tenant-plugin-executor";

// ── Active bundle lookup ──────────────────────────────────────────

interface TenantScheduledFetcher extends Fetcher {
	ready(): Promise<true>;
	scheduled?: (
		controller: ScheduledController,
		completed: () => Promise<void>,
	) => Promise<{ ok: true } | { ok: false; error: string }>;
}

async function lookupActiveBundle(
	env: Env,
	slug: string,
): Promise<TenantBundle | null> {
	return getActiveTenantBundle(cmsDb(env), slug);
}

async function listActiveBundles(env: Env): Promise<TenantBundle[]> {
	return listActiveTenantBundles(cmsDb(env));
}

/** Recovery refuses duplicate active rows hidden by normal serving's LIMIT 1. */
export async function lookupUniqueRecoveryBundle(
	env: Env,
	slug: string,
): Promise<RecoveryBundleIdentity | null> {
	const versions = await listTenantBundles(cmsQueryDb(env), slug);
	const active = versions.filter((version) => version.isActive);
	return active.length === 1
		? { slug, version: active[0]!.version, etag: active[0]!.etag }
		: null;
}

// ── Per-tenant RPC entrypoints ────────────────────────────────────
//
// Dynamic Workers can't yet receive native R2 bindings via the factory `env`,
// so media remains a WorkerEntrypoint stub.

interface TenantCachedAssetProps {
	siteId: string;
	slug: string;
	restoreEpoch: number;
	hostname: string;
	r2BucketName: string;
	publicPathPrefix: string | null;
	sourceEtag?: string;
}

/** Trusted loopback only. The default router checks routing and restore permits first. */
export class TenantCachedAssets extends WorkerEntrypoint<
	Env,
	TenantCachedAssetProps
> {
	async fetch(request: Request): Promise<Response> {
		// authz: public — trusted tenant props supplied after gateway routing and restore admission.
		const url = new URL(request.url);
		const props = this.ctx.props;
		const staticResponse = await staticAssetResponse(
			request,
			this.env.TENANT_BUNDLES,
			props.slug,
			url.pathname,
		);
		if (staticResponse) return staticResponse;
		if (props.sourceEtag) {
			const result = await imageTransformResponse(
				this.env,
				props,
				this.env.CF_ACCOUNT_ID,
				this.env.CLOUDFLARE_R2_API_TOKEN!,
				url,
				props.sourceEtag,
			);
			if (result?.status === 200) {
				result.headers.set(
					"Cache-Control",
					"public, max-age=31536000, immutable",
				);
				result.headers.set(
					"ETag",
					await imageRepresentationEtag(props.sourceEtag, url),
				);
				return result;
			}
		}
		return new Response(null, {
			status: 404,
			headers: { "Cache-Control": "private, no-store" },
		});
	}
}

// Keep a timer active if a nested DO read RPC stalls, then retry once. The
// four-second bound sits beyond the observed production DO query tail. Only
// plain SELECTs are retried: writes can complete even when their reply is lost.
const TENANT_DB_READ_TIMEOUT_MS = 4_000;
const TENANT_DB_DIAGNOSTIC_SAMPLE_RATE = 0.01;
const writeTenantDbDiagnostic = createTelemetryWriter(
	"cms.tenant_db.diagnostics",
);

class TenantDbReadTimeout extends Error {
	constructor() {
		super("Tenant database read RPC timed out");
	}
}

async function boundedTenantDbRead<T>(call: () => Promise<T>): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			call(),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new TenantDbReadTimeout()),
					TENANT_DB_READ_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
	}
}

async function retryTenantDbRead<T>(
	call: () => Promise<T>,
	operation: string,
	tenant: string,
): Promise<T> {
	try {
		return await boundedTenantDbRead(call);
	} catch (error) {
		if (!(error instanceof TenantDbReadTimeout)) throw error;
		console.warn(
			`[cms-runtime] tenant database ${operation} timed out; retrying`,
			{
				tenant,
			},
		);
		return await boundedTenantDbRead(call);
	}
}

/** An outer loader permit ends when fetch returns a Response. RPCs can outlive
 * that boundary, so each tenant storage call holds its own exact-site permit. */
function withTenantStoragePermit<T>(
	env: Env,
	identity: { siteId: string; slug: string; restoreEpoch: number },
	run: () => Promise<T>,
): Promise<T> {
	return withSharedCmsRestorePermit(env, identity, run);
}

export class TenantEmDashDB extends WorkerEntrypoint<
	Env,
	{ name: string; siteId: string; slug: string; restoreEpoch: number }
> {
	private withPermit<T>(run: () => Promise<T>): Promise<T> {
		return withTenantStoragePermit(this.env, this.ctx.props, run);
	}

	private stub(): EmDashDBStub {
		return durableObjectStubByName(
			this.env.DB_DO,
			this.env,
			this.ctx.props.name,
		) as unknown as EmDashDBStub;
	}

	async executeCollectionDeletionGuard(
		input: CollectionDeletionGuardInput,
	): Promise<CollectionDeletionGuardResult> {
		return this.withPermit(() =>
			this.stub().executeCollectionDeletionGuardWithRestorePermit(
				this.ctx.props,
				input,
			),
		);
	}

	async query(
		sql: string,
		params?: unknown[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult> {
		const selectOnly = PLAIN_SELECT_PATTERN.test(sql) && !sql.includes(";");
		// Keep entry/resolution breadcrumbs together; retries and failures stay unsampled.
		const diagnostic = Math.random() < TENANT_DB_DIAGNOSTIC_SAMPLE_RATE;
		if (diagnostic)
			writeTenantDbDiagnostic(() =>
				console.info("[cms-runtime] tenant database query entered", {
					tenant: this.ctx.props.name,
					selectOnly,
					tableGroup: tenantDbQueryFamily(sql),
					sampleRate: TENANT_DB_DIAGNOSTIC_SAMPLE_RATE,
				}),
			);
		// Keep this WorkerEntrypoint invocation pending until the nested DO RPC settles.
		const result = selectOnly
			? await retryTenantDbRead(
					() =>
						this.stub().queryWithRestorePermit(
							this.ctx.props,
							sql,
							params,
							opts,
						),
					"SELECT RPC",
					this.ctx.props.name,
				)
			: await this.stub().queryWithRestorePermit(
					this.ctx.props,
					sql,
					params,
					opts,
				);
		if (diagnostic)
			writeTenantDbDiagnostic(() =>
				console.info("[cms-runtime] tenant database query resolved", {
					tenant: this.ctx.props.name,
					selectOnly,
					sampleRate: TENANT_DB_DIAGNOSTIC_SAMPLE_RATE,
				}),
			);
		return result;
	}

	async batchQuery(
		statements: DoQueryStatement[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult[]> {
		const selectOnly = statements.every(
			(statement) =>
				PLAIN_SELECT_PATTERN.test(statement.sql) &&
				!statement.sql.includes(";"),
		);
		const diagnostic = Math.random() < TENANT_DB_DIAGNOSTIC_SAMPLE_RATE;
		if (diagnostic)
			writeTenantDbDiagnostic(() =>
				console.info("[cms-runtime] tenant database batch entered", {
					tenant: this.ctx.props.name,
					selectOnly,
					count: statements.length,
					sampleRate: TENANT_DB_DIAGNOSTIC_SAMPLE_RATE,
				}),
			);
		const result = selectOnly
			? await retryTenantDbRead(
					() =>
						this.stub().batchQueryWithRestorePermit(
							this.ctx.props,
							statements,
							opts,
						),
					"SELECT batch RPC",
					this.ctx.props.name,
				)
			: await this.stub().batchQueryWithRestorePermit(
					this.ctx.props,
					statements,
					opts,
				);
		if (diagnostic)
			writeTenantDbDiagnostic(() =>
				console.info("[cms-runtime] tenant database batch resolved", {
					tenant: this.ctx.props.name,
					selectOnly,
					sampleRate: TENANT_DB_DIAGNOSTIC_SAMPLE_RATE,
				}),
			);
		return result;
	}
}

/**
 * TenantR2 — per-tenant R2 stub via S3-compatible REST. Per Cloudflare,
 * the simplest cross-account R2 access from a Worker is the
 * `https://api.cloudflare.com/client/v4/accounts/{id}/r2/buckets/{bucket}/objects/{key}`
 * endpoint, which uses the same API token. We expose a minimal subset:
 *   get(key) → R2ObjectBody-ish
 *   put(key, value, opts?)
 *   delete(key)
 *   head(key)
 *   list({ prefix?, limit?, cursor? })
 *
 * EmDash's storage adapter consumes the object body as a stream, including
 * during site transfer. Keep reads and writes streaming across the tenant
 * boundary so a package's media does not have to fit in Worker memory.
 */
export class TenantR2 extends WorkerEntrypoint<
	Env,
	{
		bucketName: string;
		accountId: string;
		token: string;
		siteId: string;
		slug: string;
		restoreEpoch: number;
	}
> {
	private withPermit<T>(run: () => Promise<T>): Promise<T> {
		return withTenantStoragePermit(this.env, this.ctx.props, run);
	}

	private url(key: string): string {
		const p = this.ctx.props;
		return `${CF_API}/accounts/${p.accountId}/r2/buckets/${p.bucketName}/objects/${encodeURIComponent(key)}`;
	}

	async get(key: string): Promise<{
		body: ReadableStream<Uint8Array>;
		httpEtag: string;
		size: number;
		httpMetadata: { contentType?: string; cacheControl?: string };
	} | null> {
		const res = await fetch(this.url(key), {
			headers: r2RestHeaders(this.ctx.props.token, this.env.CF_R2_JURISDICTION),
		});
		if (res.status === 404) return null;
		if (!res.ok || !res.body) throw new Error(`R2 get failed: ${res.status}`);
		const contentLength = res.headers.get("content-length");
		const declaredSize = contentLength === null ? NaN : Number(contentLength);
		const size =
			Number.isSafeInteger(declaredSize) && declaredSize >= 0
				? declaredSize
				: (await this.head(key))?.size;
		if (size === undefined)
			throw new Error("R2 get failed: object disappeared");
		return {
			body: res.body,
			httpEtag: res.headers.get("etag") ?? "",
			size,
			httpMetadata: {
				contentType: res.headers.get("content-type") ?? undefined,
				cacheControl: res.headers.get("cache-control") ?? undefined,
			},
		};
	}

	async head(key: string): Promise<{ httpEtag: string; size: number } | null> {
		// Cloudflare's REST object GET omits Content-Length, and its object
		// endpoint rejects HEAD (405). The list endpoint exposes exact object
		// size without consuming the GET body stream.
		let cursor: string | undefined;
		for (;;) {
			const page = await this.list({ prefix: key, limit: 1000, cursor });
			const object = page.objects.find((item) => item.key === key);
			if (object) {
				if (!Number.isSafeInteger(object.size) || object.size < 0)
					throw new Error("R2 head failed: invalid object size");
				return {
					httpEtag: object.etag.startsWith('"')
						? object.etag
						: `"${object.etag}"`,
					size: object.size,
				};
			}
			if (!page.truncated) return null;
			if (!page.cursor || page.cursor === cursor)
				throw new Error("R2 head failed: object list cursor did not advance");
			cursor = page.cursor;
		}
	}

	async put(
		key: string,
		value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array> | string,
		opts?: { httpMetadata?: { contentType?: string; cacheControl?: string } },
	): Promise<{ httpEtag: string; size: number }> {
		return this.withPermit(async () => {
			const headers = r2RestHeaders(
				this.ctx.props.token,
				this.env.CF_R2_JURISDICTION,
			);
			if (opts?.httpMetadata?.contentType) {
				headers["Content-Type"] = opts.httpMetadata.contentType;
			}
			if (opts?.httpMetadata?.cacheControl) {
				headers["Cache-Control"] = opts.httpMetadata.cacheControl;
			}
			const res = await fetch(this.url(key), {
				method: "PUT",
				headers,
				body:
					value instanceof Uint8Array ? Uint8Array.from(value).buffer : value,
			});
			if (!res.ok) throw new Error(`R2 put failed: ${res.status}`);
			// Cloudflare's object PUT response does not report the stored byte count.
			// The native R2 adapter returns it, so read the object metadata back.
			const stored = await this.head(key);
			if (!stored) throw new Error("R2 put failed: object missing after write");
			return { httpEtag: stored.httpEtag, size: stored.size };
		});
	}

	async delete(key: string): Promise<void> {
		await this.withPermit(async () => {
			const res = await fetch(this.url(key), {
				method: "DELETE",
				headers: r2RestHeaders(
					this.ctx.props.token,
					this.env.CF_R2_JURISDICTION,
				),
			});
			if (!res.ok && res.status !== 404) {
				throw new Error(`R2 delete failed: ${res.status}`);
			}
		});
	}

	async list(opts?: {
		prefix?: string;
		limit?: number;
		cursor?: string;
	}): Promise<{
		objects: Array<{ key: string; size: number; etag: string }>;
		truncated: boolean;
		cursor?: string;
	}> {
		const p = this.ctx.props;
		const url = new URL(
			`${CF_API}/accounts/${p.accountId}/r2/buckets/${p.bucketName}/objects`,
		);
		if (opts?.prefix) url.searchParams.set("prefix", opts.prefix);
		if (opts?.limit) url.searchParams.set("per_page", String(opts.limit));
		if (opts?.cursor) url.searchParams.set("cursor", opts.cursor);
		const res = await fetch(url.toString(), {
			headers: r2RestHeaders(p.token, this.env.CF_R2_JURISDICTION),
		});
		if (!res.ok) throw new Error(`R2 list failed: ${res.status}`);
		const data = (await res.json()) as {
			result: Array<{ key: string; size: number; etag: string }>;
			result_info?: { cursor?: string; is_truncated?: boolean };
		};
		return {
			objects: data.result ?? [],
			truncated: data.result_info?.is_truncated ?? false,
			cursor: data.result_info?.cursor,
		};
	}
}

/**
 * TenantSession — per-tenant key prefixing over shared SESSION KV. Writes
 * acquire a restore permit inside this RPC boundary before touching KV.
 */
export class TenantSession extends WorkerEntrypoint<
	Env,
	{ siteId: string; slug: string; restoreEpoch: number }
> {
	async get(key: string): Promise<string | null> {
		return await this.env.SESSION.get(`${this.ctx.props.slug}:${key}`);
	}
	async put(
		key: string,
		value: string,
		opts?: { expirationTtl?: number },
	): Promise<void> {
		await withTenantStoragePermit(this.env, this.ctx.props, () =>
			this.env.SESSION.put(`${this.ctx.props.slug}:${key}`, value, opts),
		);
	}
	async delete(key: string): Promise<void> {
		await withTenantStoragePermit(this.env, this.ctx.props, () =>
			this.env.SESSION.delete(`${this.ctx.props.slug}:${key}`),
		);
	}
}

function safeTailFrame(stack: string | undefined): string | undefined {
	const line = stack?.split("\n").at(1);
	const match = line?.match(/^\s*at\s+([\w.$<>]+)\s+\(([\w./:@-]+:\d+:\d+)\)/);
	return match ? `${match[1]} @ ${match[2]}` : undefined;
}

/** Dynamic Worker console output is otherwise discarded by Worker Loader. */
export class TenantRuntimeFailureTail extends WorkerEntrypoint<
	Env,
	{ slug: string }
> {
	async tail(events: TraceItem[]): Promise<void> {
		for (const event of events) {
			const response =
				event.event && "response" in event.event
					? event.event.response
					: undefined;
			const status = response?.status;
			const authRejectionCodes = cmsAuthRejectionCodes(event.logs);
			if (
				(status === undefined || status < 500) &&
				event.exceptions.length === 0 &&
				!event.logs.some((log) => log.level === "error") &&
				event.outcome === "ok" &&
				authRejectionCodes.length === 0
			) {
				continue;
			}
			// Keep tenant content, request URLs, SQL and error messages out of the
			// parent Logpush stream. Names and source frames locate failing code.
			console.error("[cms-runtime] tenant worker failure", {
				tenant: this.ctx.props.slug,
				status,
				outcome: event.outcome,
				wallMs: event.wallTime,
				exceptions: event.exceptions.map((error) => ({
					name: error.name,
					frame: safeTailFrame(error.stack),
				})),
				errorLogs: event.logs
					.filter((log) => log.level === "error")
					.flatMap((log) => log.errorInfo ?? [])
					.filter((error) => error !== null)
					.map((error) => ({
						name: error.name,
						frame: safeTailFrame(error.stack),
					})),
				logLevels: event.logs.map((log) => log.level),
				authRejectionCodes,
			});
		}
	}
}

// ── Bundle assembly ───────────────────────────────────────────────

export async function loadBundleModules(
	env: Env,
	r2Prefix: string,
	opts: { spans?: ParentSpans } = {},
): Promise<CmsBundle> {
	const packed = await readCmsBundle(env.TENANT_BUNDLES, r2Prefix);
	if (opts.spans) {
		opts.spans["bundle.packed"] = 1;
		opts.spans["bundle.packedGzip"] = 1;
	}
	return packed;
}

const TENANT_RUNTIME_ENTRYPOINT_MODULE = "__tedix_cms_runtime_entrypoint.mjs";

type BundleDatabaseAdapter = "d1" | "durableObjects" | "unknown";

type BundleDatabaseAdapterReport = {
	adapter: BundleDatabaseAdapter;
	evidence: string[];
};

type ActiveBundleRuntimeReport = BundleDatabaseAdapterReport & {
	mainModule: string;
	moduleCount: number;
};

/**
 * Read the database adapter from the bundle's compiled `virtual:emdash/config`
 * module: `"database": { "entrypoint": "<module>", "config": { "binding": … } }`.
 * Astro emits that object pretty-printed, so match on whitespace-tolerant
 * patterns rather than exact minified strings.
 */
export function detectBundleDatabaseAdapter(
	modules: Record<string, { js: string }>,
): BundleDatabaseAdapterReport {
	const evidence = new Set<string>();
	for (const module of Object.values(modules)) {
		const entrypoint = module.js.match(
			/"database"\s*:\s*\{\s*"entrypoint"\s*:\s*"([^"]+)"/,
		)?.[1];
		if (entrypoint) evidence.add(`entrypoint "${entrypoint}"`);
		if (/"binding"\s*:\s*"DB_DO"/.test(module.js)) {
			evidence.add('binding "DB_DO"');
		}
	}

	const evidenceList = Array.from(evidence).sort();
	if (
		evidenceList.some(
			(item) => item.includes("do-sql") || item === 'binding "DB_DO"',
		)
	) {
		return { adapter: "durableObjects", evidence: evidenceList };
	}
	if (evidenceList.some((item) => item.includes("/db/d1"))) {
		return { adapter: "d1", evidence: evidenceList };
	}
	return { adapter: "unknown", evidence: evidenceList };
}

export function tenantRuntimeEntrypointModule(mainModule: string): {
	js: string;
} {
	return {
		js: `
import { WorkerEntrypoint } from "cloudflare:workers";
import tenantHandler from ${JSON.stringify(mainModule)};

export default class TenantRuntimeEntrypoint extends WorkerEntrypoint {
	async fetch(request) {
		if (typeof tenantHandler.fetch !== "function") {
			return new Response("Tenant bundle has no fetch handler", { status: 500 });
		}
		try {
			const response = await tenantHandler.fetch(request, this.env, this.ctx);
			const contentType = response.headers.get("content-type") ?? "";
			if (!response.body || !(
				contentType.startsWith("text/html") ||
				contentType.startsWith("application/xml") ||
				contentType.startsWith("text/xml") ||
				contentType.startsWith("application/json") ||
				response.status >= 400
			)) return response;
			// Drain render errors before the Loader stream boundary strips their details.
			return new Response(await response.arrayBuffer(), response);
		} catch (error) {
			const details = [];
			let current = error;
			for (let depth = 0; current && depth < 4; depth++) {
				details.push(current instanceof Error
					? current.name + ": " + (current.message || "(empty message)")
					: String(current));
				current = current instanceof Error ? current.cause : undefined;
			}
			throw new Error("Tenant response failed: " + (details.join("; caused by ") || String(error)).slice(0, 4096));
		}
	}

	// Starting this isolate evaluates only module scope, where Workers forbid
	// I/O, so the cron fanout can prove the bundle loads before taking a permit.
	ready() {
		return true;
	}

	async scheduled(controller, completed) {
		if (typeof tenantHandler.scheduled !== "function") {
			await completed?.();
			return { ok: true };
		}
		const pending = new Set();
		let waitUntilFailed = false;
		let waitUntilError;
		const tenantCtx = new Proxy(this.ctx, {
			get(target, key) {
				if (key === "waitUntil") {
					return (promise) => {
						const tracked = Promise.resolve(promise).then(
							() => pending.delete(tracked),
							(error) => {
								pending.delete(tracked);
								if (!waitUntilFailed) {
									waitUntilFailed = true;
									waitUntilError = error;
								}
							},
						);
						pending.add(tracked);
						target.waitUntil(promise);
					};
				}
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		let handlerFailed = false;
		let handlerError;
		try {
			await tenantHandler.scheduled(controller, this.env, tenantCtx);
		} catch (error) {
			handlerFailed = true;
			handlerError = error;
		}
		while (pending.size > 0) await Promise.all(pending);
		await completed?.();
		if (handlerFailed) return { ok: false, error: String(handlerError) };
		if (waitUntilFailed) return { ok: false, error: String(waitUntilError) };
		return { ok: true };
	}
}
`,
	};
}

/**
 * Parent-side spans for one request.
 *
 * The tenant isolate reports its own Server-Timing (`rt.*`, `render`, `db.*`),
 * which does not cover the parent: a request can spend most of its wall time
 * in `env.LOADER.get()`'s factory (hundreds of R2 module reads) while the inner
 * worker reports a short render. `loader.factory`
 * appearing at all means the Worker Loader cache missed and the bundle was
 * re-fetched — that is the signal to look at, not just its duration.
 */
type ParentSpans = { [name: string]: number };

async function span<T>(
	spans: ParentSpans,
	name: string,
	fn: () => Promise<T>,
): Promise<T> {
	const started = Date.now();
	try {
		return await fn();
	} finally {
		spans[name] = (spans[name] ?? 0) + (Date.now() - started);
	}
}

function parentServerTiming(spans: ParentSpans): string | null {
	const entries = Object.entries(spans);
	if (entries.length === 0) return null;
	return entries
		.map(([name, dur]) => `tedix_${name};dur=${dur}`)
		.join(", ")
		.replaceAll(".", "_");
}

const tenantLoaderRecovery = new TenantLoaderRecovery();

/** An absent or mismatched site ID keeps registry execution off by default. */
export function tenantPluginCanaryEnabled(
	canarySiteId: string | undefined,
	siteId: string,
): boolean {
	return !!canarySiteId && canarySiteId === siteId;
}

export function getTenantEntrypoint(
	env: Env,
	ctx: ExecutionContext,
	args: {
		accountId: string;
		r2Token: string;
		bundle: TenantBundle;
		/**
		 * Per-tenant derivation of CMS_INTERNAL_AUTH_TOKEN — see
		 * ./tenant-internal-auth. Deterministic in (shared secret, slug, bundle
		 * version, restore epoch), so the value baked into the isolate on a loader cache miss
		 * always matches what the request path rewrites the header to.
		 */
		internalAuthToken: string | undefined;
		humanAuthKey: string | undefined;
		org: OrgInfo;
		slug: string;
		restoreEpoch: number;
		spans: ParentSpans;
		invocation: "fetch" | "scheduled";
	},
	loaderKey?: string,
): Fetcher {
	const {
		accountId,
		r2Token,
		bundle,
		internalAuthToken,
		humanAuthKey,
		org,
		slug,
		restoreEpoch,
		spans,
	} = args;
	const pluginCanaryEnabled = tenantPluginCanaryEnabled(
		(env as Env & { CMS_PLUGIN_CANARY_SITE_ID?: string })
			.CMS_PLUGIN_CANARY_SITE_ID,
		org.siteId,
	);
	const loaderHost = {
		surface: "cms_tenant_runtime",
		reason:
			args.invocation === "scheduled"
				? "cms_tenant_scheduled"
				: "cms_tenant_fetch",
	} as const;
	const handle = withDynamicWorkerLoaderDiagnostics(env.LOADER, loaderHost).get(
		`${
			loaderKey ??
			tenantLoaderRecovery.snapshot(
				`${tenantRuntimeCacheKey(slug, bundle, org, env)}@restore:${restoreEpoch}`,
			).key
		}@plugin-host:${pluginCanaryEnabled ? "canary" : "off"}`,
		async () => {
			recordDynamicWorkerLoaderFactory(loaderHost);
			const { mainModule, modules } = await span(
				spans,
				"loader.factory.modules",
				() =>
					loadBundleModules(env, bundle.r2Prefix, {
						spans,
					}),
			);
			spans["loader.factory.moduleCount"] = Object.keys(modules).length;
			modules[TENANT_RUNTIME_ENTRYPOINT_MODULE] =
				tenantRuntimeEntrypointModule(mainModule);

			// Per-tenant RPC stubs. `ctx.exports.<Class>({ props })` returns a
			// Fetcher/stub that hydrates the receiving entrypoint with `props`.
			// See workers-types `LoopbackServiceStub`. The runtime `ctx.exports`
			// type is generic over `Cloudflare.GlobalProps['mainModule']`, but
			// the cross-file `mainModule: typeof import("./src/index")` plumbing
			// in worker-configuration.d.ts isn't reaching the call site in this
			// workspace's tsconfig. Re-shape via a narrow interface so call
			// sites are still type-checked.
			interface TenantStubFactories {
				CmsOutboundProxy(opts: {
					props: { siteId: string; slug: string; restoreEpoch: number };
				}): Fetcher;
				TenantEmDashDB(opts: {
					props: {
						name: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantR2(opts: {
					props: {
						accountId: string;
						bucketName: string;
						token: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantSession(opts: {
					props: { siteId: string; slug: string; restoreEpoch: number };
				}): Fetcher;
				TenantAiSearch(opts: {
					props: {
						instanceId: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantPluginHost(opts: {
					props: {
						tenantSlug: string;
						siteId: string;
						bucketName: string;
						accountId: string;
						r2Token: string;
						restoreEpoch: number;
					};
				}): Fetcher;
				TenantRuntimeFailureTail(opts: { props: { slug: string } }): Fetcher;
			}
			const tenantExports = ctx.exports as unknown as TenantStubFactories;
			const tenantOutbound = tenantExports.CmsOutboundProxy({
				props: { siteId: org.siteId, slug, restoreEpoch },
			});
			const tenantR2 = tenantExports.TenantR2({
				props: {
					bucketName: org.r2BucketName,
					accountId,
					token: r2Token,
					siteId: org.siteId,
					slug,
					restoreEpoch,
				},
			});
			const tenantSession = tenantExports.TenantSession({
				props: { siteId: org.siteId, slug, restoreEpoch },
			});
			const tenantEmDashDB = tenantExports.TenantEmDashDB({
				props: { name: slug, siteId: org.siteId, slug, restoreEpoch },
			});
			const tenantAiSearch = tenantExports.TenantAiSearch({
				props: {
					instanceId: await tenantAiSearchInstanceId(slug),
					siteId: org.siteId,
					slug,
					restoreEpoch,
				},
			});
			const tenantPluginHost = pluginCanaryEnabled
				? tenantExports.TenantPluginHost({
						props: {
							tenantSlug: slug,
							siteId: org.siteId,
							bucketName: org.r2BucketName,
							accountId,
							r2Token,
							restoreEpoch,
						},
					})
				: null;
			return {
				compatibilityDate: "2026-05-14",
				compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
				mainModule: TENANT_RUNTIME_ENTRYPOINT_MODULE,
				modules,
				tails: [tenantExports.TenantRuntimeFailureTail({ props: { slug } })],
				globalOutbound: tenantOutbound,
				env: {
					DB_DO: tenantEmDashDB,
					MEDIA: tenantR2,
					SESSION: tenantSession,
					AI_SEARCH: tenantAiSearch,
					...(tenantPluginHost ? { PLUGIN_HOST: tenantPluginHost } : {}),
					// ASSETS binding intentionally omitted — Worker Loader doesn't
					// support Workers Assets. @astrojs/cloudflare calls env.ASSETS.fetch()
					// only for unmatched static paths; that TypeError is caught in the
					// loaderErr handler below and returned as 404.
					ORG_SLUG: slug,
					CMS_SITE_ID: org.siteId,
					SITE_TITLE: org.siteTitle,
					ENVIRONMENT: env.ENVIRONMENT,
					// Platform discovery defaults consumed by locked Tedix
					// Emdash plugins. Search Console verification and
					// robots policy are synced into native site:seo during
					// bundle deploy, not read from runtime env fallbacks.
					PLATFORM_BRANDING: org.brandingJson ?? "",
					PLATFORM_SOCIAL_LINKS: org.socialJson ?? "",
					// Tedix platform API base URL — used by trusted plugins
					// (e.g. emdash-newsletter) to call /rpc/tediEmail/sendEmail
					// from inside the tenant isolate. Falls back to the
					// per-environment default when PLATFORM_API_URL isn't set
					// on the cms-runtime Worker.
					PLATFORM_API_URL: resolveTenantPlatformApiUrl(env),
					// Descope project ID — required by the tenant's Descope auth
					// module (./src/auth/descope.ts) to validate admin JWTs.
					// Set via CF secret on this Worker; tenant reads via cloudflare:workers env.
					...(env.DESCOPE_PROJECT_ID
						? { DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID }
						: {}),
					...(env.DESCOPE_BASE_URL
						? { DESCOPE_BASE_URL: env.DESCOPE_BASE_URL }
						: {}),
					// Not the Worker-level shared secret. `internalAuthToken` is this
					// tenant's HMAC derivation of it; the parent verifies the real
					// secret and rewrites the inbound header to this value before
					// dispatch. A compromised tenant bundle therefore cannot read a
					// credential that authenticates against any other tenant. See
					// ./tenant-internal-auth.
					...(internalAuthToken
						? { CMS_INTERNAL_AUTH_TOKEN: internalAuthToken }
						: {}),
					...(humanAuthKey
						? {
								CMS_HUMAN_AUTH_KEY: humanAuthKey,
								CMS_HUMAN_AUTH_SITE_ID: org.siteId,
								CMS_HUMAN_AUTH_BUNDLE_ETAG: bundle.etag,
							}
						: {}),
					// Never forward the fleet key: tenant bundles only receive a
					// deterministic tenant-scoped derivative. Rotation preserves the
					// upstream new,old read-key order.
					...(env.EMDASH_ENCRYPTION_KEY
						? {
								EMDASH_ENCRYPTION_KEY: await deriveTenantEmdashEncryptionKeys(
									env.EMDASH_ENCRYPTION_KEY,
									org.siteId,
								),
							}
						: {}),
					DESCOPE_TENANT_ID: org.descopeTenantId,
					// Emdash config siteUrl is origin-only. Tenant route
					// prefixes are modeled by native collection urlPattern.
					...(publicOriginFrom(org.publicSiteUrl)
						? { SITE_URL: publicOriginFrom(org.publicSiteUrl)! }
						: {}),
					// Public origin/base URL. Native Emdash SEO plus
					// Tedix discovery routes emit against this host so
					// authority accrues to the customer's domain rather
					// than *.cms.tedix.dev.
					PUBLIC_SITE_URL: org.publicSiteUrl,
					// Reverse-proxy mount path for auxiliary discovery
					// routes. Keep it separate from SITE_URL so native
					// Emdash urlPattern remains the content URL source.
					PUBLIC_PATH_PREFIX: org.publicPathPrefix ?? "",
					// Per-org default locale. When set to a non-default
					// locale (e.g. "de"), the tenant middleware redirects
					// root-locale paths to `/{locale}/...` so German content
					// can live at the site root.
					DEFAULT_LOCALE: org.defaultLocale ?? "",
				},
			};
		},
	);

	return handle.getEntrypoint();
}

const HOT_THEME_HASH = /^[a-f0-9]{64}$/;
const EMPTY_HOT_THEME = "/* no Tedix hot theme published */\n";
const hotThemeVersions = new Map<
	string,
	{ version: string | undefined; expiresAt: number }
>();

async function publicHotThemeVersion(
	env: Env,
	slug: string,
	restoreEpoch: number,
): Promise<string | undefined> {
	const key = JSON.stringify([slug, restoreEpoch]);
	const now = Date.now();
	const cached = hotThemeVersions.get(key);
	if (cached && cached.expiresAt > now) return cached.version;
	try {
		const css = await env.TENANT_BUNDLES.head(hotThemeCssKey(slug));
		const hash = css?.customMetadata?.sha256;
		let version = css ? hash : "none";
		// Themes published before hash metadata was added still need immutable URLs.
		if (css && !(hash && HOT_THEME_HASH.test(hash))) {
			const legacyCss = await env.TENANT_BUNDLES.get(hotThemeCssKey(slug));
			if (!legacyCss) return;
			const legacyText = await legacyCss.text();
			version = await sha256Hex(legacyText);
			// Keep emitted URLs available after the current theme changes.
			const revisionKey = `hot-themes/${slug}/revisions/${version.slice(0, 12)}.css`;
			const existing = await env.TENANT_BUNDLES.head(revisionKey);
			if (existing?.customMetadata?.sha256 !== version) {
				await env.TENANT_BUNDLES.put(revisionKey, legacyText, {
					httpMetadata: {
						contentType: "text/css; charset=utf-8",
						cacheControl: "public, max-age=31536000, immutable",
					},
					customMetadata: { sha256: version },
				});
			}
		}
		if (hotThemeVersions.size >= 128 && !hotThemeVersions.has(key)) {
			const first = hotThemeVersions.keys().next();
			if (!first.done) hotThemeVersions.delete(first.value);
		}
		if ((hotThemeVersions.get(key)?.expiresAt ?? 0) <= now + 10_000)
			hotThemeVersions.set(key, { version, expiresAt: now + 10_000 });
		return version;
	} catch (error) {
		console.warn("[cms-runtime] hot theme metadata unavailable", {
			slug,
			error,
		});
	}
}

async function hotThemeResponse(
	env: Env,
	slug: string,
	url: URL,
	request: Request,
): Promise<Response | null> {
	// authz: public — public tenant-site theme CSS for the resolved site.
	if (url.pathname !== HOT_THEME_PUBLIC_PATH) return null;
	const method = request.method;
	if (method !== "GET" && method !== "HEAD") {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { Allow: "GET, HEAD" },
		});
	}

	const version = url.searchParams.get("v");
	if (version !== null) {
		const headers = new Headers({
			"Content-Type": "text/css; charset=utf-8",
			"Cache-Control": "public, max-age=31536000, immutable",
		});
		if (version === "none")
			return new Response(method === "HEAD" ? null : EMPTY_HOT_THEME, {
				headers,
			});
		if (HOT_THEME_HASH.test(version)) {
			const short = version.slice(0, 12);
			for (const key of [
				`hot-themes/${slug}/revisions/${short}.css`,
				hotThemeCssKey(slug),
			]) {
				const css = await env.TENANT_BUNDLES.get(key);
				if (!css) continue;
				const text = await css.text();
				// Historical objects may lack hash metadata or a revision copy.
				// Verify the bytes before giving any object an immutable response.
				if ((await sha256Hex(text)) === version) {
					headers.set("X-Tedix-Hot-Theme-Revision", short);
					headers.set("ETag", css.httpEtag);
					return new Response(method === "HEAD" ? null : text, { headers });
				}
			}
		}
		return new Response(method === "HEAD" ? null : "Theme revision not found", {
			status: 404,
			headers: { "Cache-Control": "no-store" },
		});
	}

	const [cssObject, manifestObject] = await Promise.all([
		env.TENANT_BUNDLES.get(hotThemeCssKey(slug)),
		env.TENANT_BUNDLES.get(hotThemeManifestKey(slug)),
	]);
	let revision = "none";
	let updatedAt: string | undefined;
	if (manifestObject) {
		try {
			const manifest = (await manifestObject.json()) as {
				revision?: unknown;
				updatedAt?: unknown;
			};
			if (typeof manifest.revision === "string") revision = manifest.revision;
			if (typeof manifest.updatedAt === "string")
				updatedAt = manifest.updatedAt;
		} catch {
			revision = cssObject?.customMetadata?.revision ?? "unknown";
		}
	} else if (cssObject?.customMetadata?.revision) {
		revision = cssObject.customMetadata.revision;
	}

	const headers = new Headers({
		"Content-Type": "text/css; charset=utf-8",
		"Cache-Control":
			!url.search && publicAssetCacheEligible(request)
				? "public, max-age=60, stale-while-revalidate=300"
				: "no-store",
		"X-Tedix-Hot-Theme-Revision": revision,
	});
	if (updatedAt) headers.set("X-Tedix-Hot-Theme-Updated-At", updatedAt);
	if (cssObject?.httpEtag) headers.set("ETag", cssObject.httpEtag);

	if (!cssObject) {
		return new Response(method === "HEAD" ? null : EMPTY_HOT_THEME, {
			status: 200,
			headers,
		});
	}

	return new Response(method === "HEAD" ? null : await cssObject.text(), {
		status: 200,
		headers,
	});
}

export interface DatabaseRuntimeAdminDependencies {
	lookupActiveBundle: typeof lookupActiveBundle;
	loadBundleModules: typeof loadBundleModules;
}

const DATABASE_RUNTIME_ADMIN_DEPENDENCIES: DatabaseRuntimeAdminDependencies = {
	lookupActiveBundle,
	loadBundleModules,
};

export async function databaseRuntimeAdminResponse(
	args: {
		env: Env;
		request: Request;
		slug: string;
		url: URL;
	},
	dependencies: DatabaseRuntimeAdminDependencies = DATABASE_RUNTIME_ADMIN_DEPENDENCIES,
): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_RUNTIME_ADMIN_PATH) return null;

	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse(
			{
				ok: false,
				error: env.CMS_INTERNAL_AUTH_TOKEN
					? "unauthorized"
					: "cms-runtime missing CMS_INTERNAL_AUTH_TOKEN",
			},
			{ status: 401 },
		);
	}

	if (!["GET", "HEAD"].includes(request.method)) {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET, HEAD" } },
		);
	}

	const bundle = await dependencies.lookupActiveBundle(env, slug);
	let activeBundleReport: ActiveBundleRuntimeReport | null = null;
	if (bundle) {
		const { mainModule, modules } = await dependencies.loadBundleModules(
			env,
			bundle.r2Prefix,
		);
		activeBundleReport = {
			...detectBundleDatabaseAdapter(modules),
			mainModule,
			moduleCount: Object.keys(modules).length,
		};
	}

	return jsonResponse({
		ok: true,
		slug,
		databaseRuntime: {
			currentBackend: "durableObjects",
			durableObjectName: slug,
		},
		activeBundle: bundle
			? {
					version: bundle.version,
					r2Prefix: bundle.r2Prefix,
					etag: bundle.etag,
					mainModule: activeBundleReport?.mainModule ?? bundle.mainModule,
					moduleCount: activeBundleReport?.moduleCount ?? null,
					databaseAdapter: activeBundleReport?.adapter ?? "unknown",
					databaseAdapterEvidence: activeBundleReport?.evidence ?? [],
				}
			: null,
	});
}

// ── Main fetch handler ────────────────────────────────────────────

async function fetchCmsSite(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	knownHost?: { slug: string; customDomain: boolean } | null,
	knownAlias?: Awaited<ReturnType<typeof getCmsSiteByActiveWwwAlias>>,
	knownRestoreEpoch?: number,
	knownPageCacheConfig?: PageCacheRevisions,
	knownBundle?: TenantBundle | null,
	onPage?: (page: WarmMarketingPage) => void,
): Promise<Response> {
	const url = new URL(request.url);
	// authz: public — liveness + deployed-sha probe; serves no tenant data.
	if (
		(request.method === "GET" || request.method === "HEAD") &&
		url.hostname === cmsRuntimePlatformHosts(env).healthHostname &&
		url.pathname === "/health"
	) {
		return Response.json(
			{
				status: "ok",
				service: "cms-runtime",
				deployedSha: env.GIT_SHA,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	}
	const marketing = await marketingResponse(request, env);
	if (marketing) return marketing;
	const companionRedirect = await wwwCompanionRedirect(
		request,
		url,
		env,
		knownAlias,
	);
	if (companionRedirect) return companionRedirect;
	const resolvedHost =
		knownHost === undefined ? await resolveSlug(env, url.hostname) : knownHost;
	if (!resolvedHost) {
		return new Response("Not Found — invalid CMS hostname", { status: 404 });
	}
	const { slug } = resolvedHost;

	const accountId = env.CF_ACCOUNT_ID;
	const r2Token = env.CLOUDFLARE_R2_API_TOKEN;
	if (!accountId || !r2Token) {
		return new Response(
			"cms-runtime misconfigured: missing CF_ACCOUNT_ID or CLOUDFLARE_R2_API_TOKEN",
			{ status: 503 },
		);
	}
	// Deprovision pauses the site before invoking these service-only routes.
	// They must remain reachable even when public tenant routing is disabled.
	const databaseDeprovision = await databaseDeprovisionAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseDeprovision) return databaseDeprovision;

	const databaseContentRows = await databaseContentRowsAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseContentRows) return databaseContentRows;

	const databaseRecover = await databaseRecoverAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseRecover) return databaseRecover;

	const databaseStorage = await databaseStorageAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseStorage) return databaseStorage;
	const schemaDiagnostic = await databaseSchemaDiagnosticResponse({
		env,
		request,
		slug,
		url,
	});
	if (schemaDiagnostic) return schemaDiagnostic;

	const mediaBucketAdmin = await mediaBucketAdminResponse({
		accountId,
		env,
		r2Token,
		request,
		slug,
		url,
	});
	if (mediaBucketAdmin) return mediaBucketAdmin;

	if (url.pathname === DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH) {
		if (!(await verifyInternalCmsRequest(request, env))) {
			return jsonResponse(
				{ ok: false, error: "unauthorized" },
				{ status: 401 },
			);
		}
		const activeSite = await lookupOrg(env, slug, true);
		if (!activeSite) {
			return jsonResponse(
				{ ok: false, error: "active CMS site required" },
				{ status: 404 },
			);
		}
		const bundle = await lookupUniqueRecoveryBundle(env, slug);
		return (await databaseRecoveryBookmarkAdminResponse({
			env,
			request,
			slug,
			url,
			siteId: activeSite.siteId,
			bundle,
			readCurrentBundle: () => lookupUniqueRecoveryBundle(env, slug),
		}))!;
	}
	const recoveryAdmin = await cmsRecoveryAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (recoveryAdmin) return recoveryAdmin;
	const siteRestoreAdmin = await cmsSiteRestoreAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (siteRestoreAdmin) return siteRestoreAdmin;
	const spans: ParentSpans = {};
	const preDispatchStarted = Date.now();
	const org = await span(spans, "tenant.lookupOrg", () =>
		lookupOrg(
			env,
			slug,
			resolvedHost.customDomain ||
				hasAttestedCmsHumanIdentity(request, env.CMS_INTERNAL_AUTH_TOKEN),
		),
	);
	if (!org) {
		return new Response(`Not Found — no CMS for "${slug}"`, { status: 404 });
	}

	const brokerResponse = await handleCmsSessionBroker(
		request,
		env,
		org.descopeTenantId,
		slug,
	);
	if (brokerResponse) return brokerResponse;

	const databaseRuntimeAdmin = await databaseRuntimeAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseRuntimeAdmin) return databaseRuntimeAdmin;

	if (request.method === "GET" || request.method === "HEAD") {
		if (shouldRedirectCmsOriginRequest(request, url, env, org)) {
			// authz: public — public tenant-site robots.txt.
			if (url.pathname === "/robots.txt") {
				return applyEdgeCacheHeaders(
					originRobotsResponse(org),
					request.method,
					url.pathname,
				);
			}
			// authz: public — not a route: canonical-origin redirect for public GET/HEAD site pages.
			if (
				isOriginRedirectablePath(url.pathname) ||
				(isMarketingHost(url.hostname, env) &&
					!url.pathname.startsWith("/_") &&
					!url.pathname.startsWith("/api/"))
			) {
				const redirectTarget = canonicalPublicUrl(
					org,
					url.pathname,
					url.search,
				);
				if (redirectTarget) {
					return applyEdgeCacheHeaders(
						withCmsAgentDiscoveryLinks(
							Response.redirect(redirectTarget, 301),
							org,
						),
						request.method,
						url.pathname,
					);
				}
			}
		}
	}

	// Reverse-proxy-normalized, but not yet safe to hand to the isolate: the
	// Studio internal-auth header is still the raw shared secret at this
	// point. `tenantRequest` below is the authenticated, re-scoped copy.
	const { request: normalizedPublicRequest, url: tenantUrl } =
		normalizePublicProxyRequest(request, url, org);
	const normalizedRequest = withCmsProductSession(
		normalizedPublicRequest,
		env.CMS_INTERNAL_AUTH_TOKEN,
	);

	const hotTheme = await hotThemeResponse(env, slug, tenantUrl, request);
	if (hotTheme) return hotTheme;

	// ── WebMCP bridge + JSON-RPC endpoint (/_tedix/webmcp/*) ──────────────
	// Served at the parent level, same shape as hotThemeResponse above.
	// Tenants get the read-only default packs unless metadata policy disables
	// the surface or narrows its pack list.
	// Public proxy normalization transfers the original body stream; read its
	// normalized copy so JSON-RPC POSTs remain parseable on custom domains.
	// See ./webmcp.ts for the bridge script contract and tool implementation.
	const webMcp = await handleWebMcpRequest(
		normalizedRequest,
		org,
		tenantUrl.pathname,
		env.WEBMCP_RATE_LIMITER,
	);
	if (webMcp) return webMcp;

	// ── Static assets (/_astro/*) ─────────────────────────────────────────
	// Astro's SSR bundle can't serve static assets on its own — it needs an
	// ASSETS binding that Worker Loader doesn't supply. We store content-hashed
	// assets (fonts, CSS chunks, JS) in TENANT_BUNDLES under
	// static/{slug}/{filename} during deploy and serve them here before the
	// Worker Loader is ever invoked. Cache-Control is immutable because Astro
	// content-hashes every filename.
	// authz: public — public content-hashed Astro static assets for the tenant site.
	if (
		knownRestoreEpoch !== undefined &&
		publicAssetCacheEligible(request) &&
		(tenantUrl.pathname.startsWith("/_astro/") ||
			tenantUrl.pathname === IMAGE_ENDPOINT_ROUTE)
	) {
		const props: TenantCachedAssetProps = {
			siteId: org.siteId,
			slug,
			restoreEpoch: knownRestoreEpoch,
			hostname: url.hostname,
			r2BucketName: org.r2BucketName,
			publicPathPrefix: org.publicPathPrefix,
		};
		try {
			const factories = ctx.exports as unknown as {
				TenantCachedAssets(options: { props: TenantCachedAssetProps }): Fetcher;
				TenantR2(options: {
					props: {
						bucketName: string;
						accountId: string;
						token: string;
						siteId: string;
						slug: string;
						restoreEpoch: number;
					};
				}): { head(key: string): Promise<{ httpEtag: string } | null> };
			};
			if (tenantUrl.pathname === IMAGE_ENDPOINT_ROUTE) {
				const key = tenantMediaKeyFromHref(
					tenantUrl.searchParams.get("href"),
					org.publicPathPrefix,
				);
				if (key && parseTransformParams(tenantUrl.searchParams).ok) {
					const metadata = await factories
						.TenantR2({
							props: {
								bucketName: org.r2BucketName,
								accountId,
								token: r2Token,
								siteId: org.siteId,
								slug,
								restoreEpoch: knownRestoreEpoch,
							},
						})
						.head(key);
					if (metadata?.httpEtag) props.sourceEtag = metadata.httpEtag;
				}
			}
			if (tenantUrl.pathname.startsWith("/_astro/") || props.sourceEtag) {
				const cached = await factories
					.TenantCachedAssets({ props })
					.fetch(publicAssetCacheRequest(tenantUrl));
				if (cached.status === 200)
					return publicAssetClientResponse(
						request,
						cached,
						Boolean(props.sourceEtag),
					);
				await cached.body?.cancel();
			}
		} catch (error) {
			console.error(
				"[cms-runtime] asset cache failed; serving uncached",
				error,
			);
		}
	}
	const staticAsset = await staticAssetResponse(
		request,
		env.TENANT_BUNDLES,
		slug,
		tenantUrl.pathname,
	);
	if (staticAsset) return staticAsset;

	// ── Image transforms (/_image) ────────────────────────────────────────
	// See imageTransformResponse() above: the real Cloudflare Images binding
	// can't be forwarded into the dispatched isolate, so transforms are
	// served directly from this parent Worker. Any non-match (wrong route,
	// non-EmDash media, non-raster source, or an error) falls through to
	// Worker Loader dispatch unchanged.
	const imageTransform = await imageTransformResponse(
		env,
		org,
		accountId,
		r2Token,
		tenantUrl,
	);
	if (imageTransform) return imageTransform;
	if (isCmsDeployProbe(request) && tenantUrl.pathname === IMAGE_ENDPOINT_ROUTE)
		return new Response("Native image transform unavailable", { status: 502 });

	const bundle =
		knownBundle === undefined
			? await span(spans, "tenant.lookupBundle", () =>
					lookupActiveBundle(env, slug),
				)
			: knownBundle;
	if (!bundle) {
		return new Response(`502 — no active bundle for "${slug}"`, {
			status: 502,
		});
	}

	try {
		const site =
			knownPageCacheConfig === undefined
				? await getCmsSiteBySlug(cmsQueryDb(env), slug)
				: null;
		const pageCacheConfig = knownPageCacheConfig ?? site?.config ?? {};
		const pageRevision = pageCacheConfig.pageCacheRevision ?? "0";
		const restoreEpoch =
			knownRestoreEpoch ??
			(await getCmsRestoreEpoch(cmsQueryDb(env), {
				siteId: org.siteId,
				slug,
			}));
		if (restoreEpoch === null) return cmsRestoreFenceResponse();
		const publicPageEligible = pageCacheEligible(request, tenantUrl.pathname);
		let tenantRequest = normalizedRequest;
		const prepareTenant = async () => {
			const internalAuthToken = await deriveTenantInternalAuthToken(
				env.CMS_INTERNAL_AUTH_TOKEN,
				slug,
				bundle.version,
				restoreEpoch,
			);
			const humanAuthKey =
				org.humanAssertionBundleEtag === bundle.etag
					? await deriveTenantHumanAuthKey({
							sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
							siteId: org.siteId,
							slug,
							bundleEtag: bundle.etag,
						})
					: undefined;
			const tenantEntrypointArgs = {
				invocation: "fetch" as const,
				accountId,
				r2Token,
				bundle,
				internalAuthToken,
				humanAuthKey,
				org,
				slug,
				restoreEpoch,
				spans,
			};
			// Publication must also discard EmDash's isolate-lifetime settings cache.
			const baseLoaderKey = `${tenantRuntimeCacheKey(slug, bundle, org, env, publicPageEligible ? pageRevision : undefined)}@restore:${restoreEpoch}`;
			const fetchTenant = (tenantFetchRequest: Request) =>
				fetchWithTenantLoaderRecovery(
					tenantFetchRequest,
					baseLoaderKey,
					tenantLoaderRecovery,
					(loaderKey) =>
						getTenantEntrypoint(env, ctx, tenantEntrypointArgs, loaderKey),
					() => {
						console.warn("[cms-runtime] tenant loader clone version retry", {
							tenant: slug,
						});
					},
				);

			// Authenticate the Studio internal-auth header here, in the parent that
			// owns the shared secret, and hand the isolate only its own derived
			// value. See ./tenant-internal-auth.
			tenantRequest = rewriteTenantInternalAuthHeader(normalizedRequest, {
				sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
				tenantToken: internalAuthToken,
			});
			tenantRequest = await forwardCmsHumanAssertion({
				original: normalizedPublicRequest,
				tenantRequest,
				sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
				key: humanAuthKey,
				expected: {
					siteId: org.siteId,
					slug,
					bundleEtag: bundle.etag,
					tenantId: org.descopeTenantId,
				},
			});
			const protectedTenantRequest = await protectLeadFormIp(tenantRequest, {
				originalRequest: request,
				secret: env.LEAD_FORM_IP_HASH_HMAC_KEY,
				slug,
			});
			if (protectedTenantRequest instanceof Response) {
				return protectedTenantRequest;
			}
			tenantRequest = protectedTenantRequest;

			return fetchTenant;
		};
		let prepared: Awaited<ReturnType<typeof prepareTenant>> | undefined;
		// Every tenant dispatch goes through here, so the isolate only ever sees
		// the request after internal-auth and lead-IP de-scoping.
		const renderTenant = async (
			select: (protectedRequest: Request) => Request = (r) => r,
		): Promise<Response> => {
			prepared ??= await prepareTenant();
			if (prepared instanceof Response) return prepared;
			return prepared(select(tenantRequest));
		};

		let loaderResponse: Response;
		let pageKey: Request | null = null;
		const queryTemplate =
			slug === env.MARKETING_SITE_SLUG ? org.templateSlug : undefined;
		try {
			spans["tenant.preDispatch"] = Date.now() - preDispatchStarted;
			pageKey = publicPageEligible
				? await pageCacheKey(
						request,
						tenantUrl,
						{
							siteId: org.siteId,
							slug,
							restoreEpoch,
							bundleEtag: bundle.etag,
							bundleVersion: bundle.version,
							contentRevision: pageCacheConfig.pageCacheSharedRevision ?? "0",
						},
						queryTemplate,
					)
				: null;
			loaderResponse = await span(spans, "loader.fetch", () =>
				pageKey
					? cachedTenantPage({
							cache: tenantPageCache(),
							key: pageKey,
							templateSlug: org.templateSlug,
							pathname: tenantUrl.pathname,
							revisions: pageCacheConfig,
							waitUntil: (promise) => ctx.waitUntil(promise),
							render: () =>
								renderTenant((r) => anonymousPageRequest(r, queryTemplate)),
						})
					: renderTenant(),
			);
			if (!publicPageEligible) {
				loaderResponse = new Response(loaderResponse.body, loaderResponse);
				loaderResponse.headers.set("X-Tedix-Page-Cache", "BYPASS");
				loaderResponse.headers.set(
					"X-Tedix-Page-Cache-Reason",
					"request-not-eligible",
				);
			}
			if (isSoftNotFound(loaderResponse, tenantRequest)) {
				loaderResponse = await span(spans, "loader.notFoundFetch", () =>
					renderTenant(
						(protectedRequest) =>
							new Request(
								new URL("/404", protectedRequest.url),
								protectedRequest,
							),
					),
				);
			}
		} catch (loaderErr) {
			if (loaderErr instanceof CmsRestoreFenceUnavailableError) {
				// The site's permit coordinator failed for a moment; a closed fence
				// is refused before this point. The visitor can retry.
				console.error(`[cms-runtime] restore permit unavailable for ${slug}`);
				return cmsTemporarilyUnavailableResponse();
			}
			const loaderMsg =
				loaderErr instanceof Error ? loaderErr.message : String(loaderErr);
			// @astrojs/cloudflare calls env.ASSETS.fetch() for unmatched static paths.
			// Worker Loader doesn't support a real ASSETS binding so we omit it;
			// the resulting TypeError means "no such static file" → 404.
			if (
				loaderMsg.includes("ASSETS") ||
				loaderMsg.includes("reading 'fetch'")
			) {
				return new Response("Not Found", { status: 404 });
			}
			console.error(`[cms-runtime] loader fetch threw for ${slug}:`, loaderErr);
			return new Response(`Loader error: ${loaderMsg}`, { status: 502 });
		}

		const brokerDiagnostic = diagnoseCmsProductSession(request, env, {
			projectId: env.DESCOPE_PROJECT_ID,
			tenantId: org.descopeTenantId,
		});
		// authz: public — not a route: diagnostic log after the tenant runtime already enforced admin auth.
		if (
			brokerDiagnostic &&
			url.pathname.startsWith("/_emdash/admin") &&
			(loaderResponse.status === 401 ||
				(loaderResponse.status >= 300 && loaderResponse.status < 400))
		) {
			console.warn(
				JSON.stringify({
					event: "cms.session_broker_tenant_rejected",
					status: loaderResponse.status,
					...brokerDiagnostic,
					...diagnoseCmsTenantRejection(tenantRequest, loaderResponse),
				}),
			);
		}

		const requestHost = effectiveRequestHost(tenantRequest, tenantUrl.host);
		const response = await finishTenantResponse(
			loaderResponse,
			request,
			env,
			org,
			tenantUrl,
			requestHost,
			spans,
			restoreEpoch,
		);
		if (
			onPage &&
			pageKey &&
			response.status === 200 &&
			response.headers.get("Content-Type")?.startsWith("text/html") &&
			["HIT", "MISS", "STALE"].includes(
				response.headers.get("X-Tedix-Page-Cache") ?? "",
			)
		) {
			onPage({
				key: pageKey.url,
				tenantUrl: tenantUrl.href,
				requestHost,
				org,
				identity: { siteId: org.siteId, slug, restoreEpoch },
				revisions: pageCacheConfig,
			});
		}
		return response;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`[cms-runtime] ${slug} ${url.pathname}:`, msg);
		return new Response("Internal Server Error", { status: 500 });
	}
}

async function finishTenantResponse(
	loaderResponse: Response,
	request: Request,
	env: Env,
	org: OrgInfo,
	tenantUrl: URL,
	requestHost: string,
	spans: ParentSpans,
	restoreEpoch: number,
): Promise<Response> {
	// Buffer the response body from the Worker Loader boundary.
	// The LOADER binding returns responses as ReadableStream regardless of
	// how the inner worker serialised them (even ArrayBuffer). HTML, JSON,
	// and error responses all need to be drained here — the "content-length
	// set, unaffected" assumption was wrong: the boundary re-streams
	// everything, so JSON API error bodies arrive as empty streams without
	// this buffering step.
	let response = loaderResponse;
	const ct = loaderResponse.headers.get("content-type") ?? "";
	const shouldBuffer =
		loaderResponse.body &&
		(ct.startsWith("text/html") ||
			ct.startsWith("application/xml") ||
			ct.startsWith("text/xml") ||
			ct.startsWith("application/json") ||
			loaderResponse.status >= 400);
	if (shouldBuffer) {
		try {
			const headers = new Headers(loaderResponse.headers);
			const body = await span(spans, "loader.buffer", () =>
				loaderResponse.arrayBuffer(),
			);
			const shouldPatchReverseProxyText =
				ct.startsWith("text/html") ||
				ct.startsWith("application/xml") ||
				ct.startsWith("text/xml") ||
				ct.startsWith("text/plain");
			// `Uint8Array<ArrayBuffer>`, not bare `Uint8Array`: Emdash 0.34's
			// `db/do-sql` types side-effect import `emdash`, whose type chain
			// references `astro/client` and so pulls `lib.dom` into this
			// Worker's program. DOM's `BufferSource` accepts only an
			// `ArrayBuffer`-backed view, so the default `ArrayBufferLike`
			// type argument no longer satisfies `BodyInit`.
			let responseBody: ArrayBuffer | Uint8Array<ArrayBuffer> = body;
			if (shouldPatchReverseProxyText) {
				const decodedBody = new TextDecoder().decode(body);
				const textBody = ct.startsWith("text/html")
					? ensureWebMcpBridge(
							ensureHotThemeLink(
								decodedBody,
								publicAssetCacheEligible(request)
									? await publicHotThemeVersion(env, org.slug, restoreEpoch)
									: undefined,
							),
							org,
						)
					: canonicalizeSitemapUrls(
							decodedBody,
							sitemapUsesTrailingSlash(org, env),
							loaderResponse.headers.get("X-EmDash-Sitemap-Canonical") === "1",
						);
				const patched = patchReverseProxyHtml(textBody, org);
				responseBody =
					ct.startsWith("text/html") &&
					org.slug === env.MARKETING_SITE_SLUG &&
					usesPublicPageQueryAllowlist(org.templateSlug) &&
					pageCacheEligible(request, tenantUrl.pathname)
						? await withLeadAttribution(
								patched,
								new URL(request.url),
								tenantUrl.pathname,
							)
						: new TextEncoder().encode(patched);
			}
			headers.set("content-length", String(responseBody.byteLength));
			headers.delete("transfer-encoding");
			response = new Response(responseBody, {
				status: loaderResponse.status,
				statusText: loaderResponse.statusText,
				headers,
			});
		} catch (bufErr) {
			console.error(
				`[cms-runtime] html buffer failed for ${org.slug}:`,
				serializeException(bufErr),
			);
			response = new Response(
				`Buffer error: ${bufErr instanceof Error ? bufErr.message : String(bufErr)}`,
				{ status: 502 },
			);
		}
	}
	const location = patchReverseProxyLocation(
		response.headers.get("location"),
		org,
	);
	if (location && location !== response.headers.get("location")) {
		const headers = new Headers(response.headers);
		headers.set("location", location);
		response = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}
	response = applyEdgeResponseHeaders(
		response,
		requestHost,
		org,
		tenantUrl.pathname,
	);
	response = applyContentSignal(response);
	response = applyEdgeCacheHeaders(
		response,
		request.method,
		tenantUrl.pathname,
		pageCacheEligible(request, tenantUrl.pathname) &&
			["HIT", "MISS", "STALE"].includes(
				response.headers.get("X-Tedix-Page-Cache") ?? "",
			),
	);

	// Emit the parent-side spans. Without this the tenant isolate's own
	// Server-Timing is all you see, and a parent-side regression (a cold
	// bundle read costing 15s) is invisible — which is exactly how the
	// packed-bundle path was dropped and went unnoticed in production.
	const parentTiming = parentServerTiming(spans);
	if (parentTiming) {
		const timed = new Headers(response.headers);
		timed.append("Server-Timing", parentTiming);
		response = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: timed,
		});
	}

	return withCmsAgentDiscoveryLinks(response, org);
}

interface WarmMarketingPage {
	key: string;
	revisions: PageCacheRevisions;
	tenantUrl: string;
	requestHost: string;
	org: OrgInfo;
	identity: Pick<PageCacheIdentity, "siteId" | "slug" | "restoreEpoch">;
}

// The short routing snapshot is usable only while the existing durable
// restore reservation admits a borrower in the same epoch.
const MARKETING_ROUTE_TTL_MS = 5_000;
const MAX_WARM_MARKETING_PAGES = 256;
const warmMarketingPages = new Map<
	string,
	{
		page: WarmMarketingPage;
		expiresAt: number;
	}
>();
// Emdash's types pull in lib.dom, whose CacheStorage lacks `default`.
function tenantPageCache(): Cache {
	return (caches as unknown as { default: Cache }).default;
}

async function serveWarmMarketingPage(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	routeKey: string,
): Promise<Response | undefined> {
	const snapshot = warmMarketingPages.get(routeKey);
	if (!snapshot || snapshot.expiresAt <= Date.now()) return;
	const { page } = snapshot;
	const cached = await matchTenantPage(
		tenantPageCache(),
		new Request(page.key),
		page.revisions,
	);
	if (!cached) return;
	const hit = pageCacheHit(cached, Date.now());
	if (
		!hit.fresh ||
		!hit.response.headers.get("Content-Type")?.startsWith("text/html") ||
		snapshot.expiresAt <= Date.now()
	) {
		void hit.response.body?.cancel();
		return;
	}
	const queries = publicRestorePermitQueries(
		(task) => ctx.waitUntil(task),
		true,
		(error) => ctx.abort(error),
	);
	const permitted = await withCmsRestoreResponsePermit(
		cmsQueryDb(env),
		page.identity,
		() =>
			finishTenantResponse(
				hit.response,
				request,
				env,
				page.org,
				new URL(page.tenantUrl),
				page.requestHost,
				{},
				page.identity.restoreEpoch,
			),
		queries,
	);
	if (permitted.admitted) return permitted.value;
	void hit.response.body?.cancel();
}

/** Pauses between failed routing and admission checks for GET and HEAD. */
const PUBLIC_SERVE_RETRY_DELAYS_MS = [250, 750, 1500];
const PUBLIC_SERVE_ATTEMPTS = PUBLIC_SERVE_RETRY_DELAYS_MS.length + 1;

/** Bounded error text for logs: message plus nested causes, no stack. */
function describePublicServeError(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; current && depth < 4; depth++) {
		if (current instanceof Error) {
			parts.push(`${current.name}: ${current.message}`);
			current = current.cause;
		} else {
			parts.push(String(current));
			break;
		}
	}
	return parts.join(" <- ").slice(0, 400);
}

function isCmsDatabaseUnavailable(error: unknown): boolean {
	let current = error;
	for (let depth = 0; current && depth < 4; depth++) {
		if (current instanceof CmsRestoreFenceUnavailableError) return true;
		if (
			/\bD1\b|D1_ERROR|SQLITE|Requests queued for too long/i.test(
				current instanceof Error ? current.message : String(current),
			)
		)
			return true;
		current = current instanceof Error ? current.cause : null;
	}
	return false;
}

const runtime = {
	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext,
	): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === PUBLISHED_FALLBACK_ADMIN_PATH) {
			if (
				request.method !== "POST" ||
				!(await verifyInternalCmsRequest(request, env))
			)
				return new Response("Unauthorized", { status: 401 });
			const input = (await request.json()) as {
				slug: string;
				action: "ticket" | "block" | "unblock";
				token: string;
				generation?: string;
			};
			if (
				!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.slug) ||
				!["ticket", "block", "unblock"].includes(input.action) ||
				!["lifecycle", "deprovision"].includes(input.token)
			)
				return new Response("Invalid fallback control", { status: 400 });
			const result = await publishedFallback(env, input.slug).publishedFallback(
				input.slug,
				input.action === "ticket"
					? { action: "ticket" }
					: {
							action: input.action,
							token: input.token,
							generation: input.generation,
						},
			);
			return Response.json({ success: true, generation: result.generation });
		}
		if (url.pathname.startsWith(THEME_PREVIEW_PATH))
			return serveThemePreview(request, env, (candidate, org, tenantRequest) =>
				themePreviewEntrypoint(env, ctx, candidate, org).fetch(tenantRequest),
			);
		const { healthHostname, marketingBlogHostname } =
			cmsRuntimePlatformHosts(env);
		if (url.hostname === marketingBlogHostname)
			return redirectLegacyMarketingBlog(request, url);
		const marketingSlug = isMarketingHost(url.hostname, env)
			? env.MARKETING_SITE_SLUG
			: undefined;
		const routeKey =
			marketingSlug && pageCacheEligible(request, url.pathname)
				? JSON.stringify([
						marketingSlug,
						publicPageRequestKey(request, "tedix"),
					])
				: undefined;
		if (routeKey) {
			try {
				const hit = await serveWarmMarketingPage(request, env, ctx, routeKey);
				if (hit) return hit;
			} catch (error) {
				console.warn(
					"[cms-runtime] warm page admission failed",
					describePublicServeError(error),
				);
			}
		}
		try {
			await sweepCmsRestorePermitLeases(cmsQueryDb(env));
		} catch (error) {
			console.error("[cms-runtime] restore lease sweep failed:", error);
		}

		// Health is installation-scoped. Service-only routes must remain reachable
		// while the public site is closed for a restore; each handler checks auth.
		if (
			(url.hostname === healthHostname && url.pathname === "/health") ||
			[
				DATABASE_RUNTIME_ADMIN_PATH,
				DATABASE_CONTENT_ROWS_ADMIN_PATH,
				DATABASE_DEPROVISION_ADMIN_PATH,
				DATABASE_RECOVER_ADMIN_PATH,
				DATABASE_STORAGE_ADMIN_PATH,
				DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH,
				CMS_RECOVERY_ADMIN_PATH,
				CMS_SITE_RESTORE_ADMIN_PATH,
				DATABASE_SCHEMA_DIAGNOSTIC_PATH,
				MEDIA_BUCKET_ADMIN_PATH,
			].includes(url.pathname)
		)
			return fetchCmsSite(request, env, ctx);
		if (url.hostname === env.CLI_DOWNLOAD_HOST)
			return fetchCmsSite(request, env, ctx);
		if (!env.MARKETING_SITE_SLUG && isMarketingHost(url.hostname, env))
			return cmsRestoreFenceResponse();

		// D1 routing and admission can be retried until the request is dispatched.
		let dispatched = false;
		const fallbackSlug = publishedFallbackSlug(request, env);
		const fallback = fallbackSlug ? publishedFallback(env, fallbackSlug) : null;
		const fallbackKey = JSON.stringify([
			request.url,
			request.headers.get("accept"),
			request.headers.get("accept-language"),
			request.headers.get("accept-encoding"),
		]);
		const ticket =
			fallback && fallbackSlug
				? await fallback
						.publishedFallback(fallbackSlug, { action: "ticket" })
						.catch(() => null)
				: null;
		const readFallback = async (): Promise<Response | null> => {
			if (!fallback || !fallbackSlug) return null;
			const saved = await fallback
				.publishedFallback(fallbackSlug, { action: "read", key: fallbackKey })
				.catch(() => null);
			if (!saved?.page) return null;
			const headers = new Headers(saved.page.headers);
			headers.set("Cache-Control", "no-store");
			headers.set("X-Tedix-Page-Cache", "OUTAGE");
			return new Response(request.method === "HEAD" ? null : saved.page.body, {
				headers,
			});
		};
		const serve = async (): Promise<Response> => {
			const expiresAt = Date.now() + MARKETING_ROUTE_TTL_MS;
			const db = cmsQueryDb(env);
			const isPublicAlias =
				(request.method === "GET" || request.method === "HEAD") &&
				isWwwCompanionPublicPath(url.pathname);
			const alias = isPublicAlias
				? await getCmsSiteByActiveWwwAlias(db, url.hostname)
				: null;
			const resolved = alias
				? null
				: marketingSlug
					? { slug: marketingSlug, customDomain: false }
					: await resolveSlug(env, url.hostname);
			const slug = alias?.slug ?? marketingSlug ?? resolved?.slug;
			if (!slug) {
				dispatched = true;
				return fetchCmsSite(request, env, ctx, resolved, alias);
			}
			// Both reads stay fresh. Overlap platform metadata I/O before admission;
			// tenant content and cache bodies still require the restore permit.
			const [site, bundle] = await Promise.all([
				alias ?? getCmsSiteBySlug(db, slug),
				pageCacheEligible(request, url.pathname) || isCmsDeployProbe(request)
					? lookupActiveBundle(env, slug)
					: undefined,
			]);
			if (!site) {
				// Only an unclaimed platform subdomain is provably absent; the
				// marketing site and custom domains keep failing closed.
				if (!marketingSlug && resolved && !resolved.customDomain)
					return new Response("CMS site not found", {
						status: 404,
						headers: { "Cache-Control": "no-store" },
					});
				return cmsRestoreFenceResponse();
			}
			// authz: public — only the owning organization's published Poppy fields,
			// and only when its Poppy domain is this host; otherwise the site serves.
			if (
				url.pathname === POPPY_DISCOVERY_PATH &&
				(request.method === "GET" || request.method === "HEAD") &&
				site.organizationId
			) {
				// A failed lookup falls back to the site's own files, never to a 5xx.
				const document = await loadPoppyDiscovery(
					env,
					site.organizationId,
					url.hostname,
				).catch(() => null);
				if (document) {
					dispatched = true;
					return poppyDiscoveryResponse(request, document);
				}
			}
			const identity = {
				siteId: site.id,
				slug: site.slug,
				restoreEpoch: site.restoreEpoch,
			};
			const run = () =>
				fetchCmsSite(
					request,
					env,
					ctx,
					resolved,
					alias,
					site.restoreEpoch,
					site.config ?? {},
					bundle,
					routeKey && !alias
						? (page) => {
								if (
									!usesPublicPageQueryAllowlist(page.org.templateSlug) ||
									page.identity.siteId !== identity.siteId ||
									expiresAt <= Date.now() ||
									(warmMarketingPages.get(routeKey)?.expiresAt ?? 0) > expiresAt
								)
									return;
								if (
									warmMarketingPages.size >= MAX_WARM_MARKETING_PAGES &&
									!warmMarketingPages.has(routeKey)
								) {
									const first = warmMarketingPages.keys().next();
									if (!first.done) warmMarketingPages.delete(first.value);
								}
								warmMarketingPages.set(routeKey, { page, expiresAt });
							}
						: undefined,
				);
			const restoreQueries = publicRestorePermitEligible(request)
				? () =>
						publicRestorePermitQueries(
							(task) => ctx.waitUntil(task),
							false,
							(error) => ctx.abort(error),
						)
				: undefined;
			const permitted = await withCmsRestoreResponsePermit(
				db,
				identity,
				async () => {
					dispatched = true;
					if (
						request.method !== "POST" ||
						!isMarketingContactPath(url.pathname)
					)
						return isCmsDeployProbe(request)
							? serveCmsDeployProbe(
									request,
									bundle,
									() => lookupActiveBundle(env, slug),
									run,
								)
							: run();
					return withSharedCmsRestorePermit(env, identity, run);
				},
				leasedCmsRestorePermitQueries({
					waitUntil: (task) => ctx.waitUntil(task),
					abort: (error) => ctx.abort(error),
				}),
				restoreQueries?.(),
				restoreQueries,
			);
			return permitted.admitted ? permitted.value : cmsRestoreFenceResponse();
		};
		const replayable = request.method === "GET" || request.method === "HEAD";
		for (let attempt = 1; ; attempt++) {
			try {
				const response = await serve();
				if (
					response.status === 503 &&
					response.headers.get("X-Tedix-Cms-Unavailable") === "transient"
				) {
					const saved = await readFallback();
					if (saved) {
						void response.body?.cancel();
						return saved;
					}
				}
				if (
					fallback &&
					fallbackSlug &&
					ticket?.generation &&
					request.method === "GET"
				) {
					ctx.waitUntil(
						savePublishedPage(response, (page) =>
							fallback.publishedFallback(fallbackSlug, {
								action: "save",
								key: fallbackKey,
								generation: ticket.generation!,
								page,
							}),
						).catch((error) =>
							console.error(
								"[cms-runtime] published fallback save failed",
								error,
							),
						),
					);
				}
				return response;
			} catch (error) {
				const detail = describePublicServeError(error);
				if (isCmsDatabaseUnavailable(error)) {
					const saved = await readFallback();
					if (saved) return saved;
				}
				if (replayable && !dispatched && attempt < PUBLIC_SERVE_ATTEMPTS) {
					console.warn("[cms-runtime] public request failed; retrying", {
						attempt,
						detail,
					});
					await new Promise((resolve) =>
						setTimeout(resolve, PUBLIC_SERVE_RETRY_DELAYS_MS[attempt - 1]),
					);
					continue;
				}
				console.error("[cms-runtime] public request failed:", {
					attempt,
					detail,
				});
				return cmsTemporarilyUnavailableResponse();
			}
		}
	},

	async scheduled(
		controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		const startedAt = Date.now();
		ctx.waitUntil(
			cleanupThemeCandidates(env.TENANT_BUNDLES).catch((error) =>
				console.error("cms.theme-candidate.cleanup-failed", error),
			),
		);
		try {
			await sweepCmsRestorePermitLeases(cmsQueryDb(env), true);
		} catch (error) {
			console.error("[cms-runtime] restore lease sweep failed:", error);
		}
		// Only retention runs have a platform-bounded lifetime.
		// The production cron reaches :10 UTC once per hour.
		if (new Date(controller.scheduledTime).getUTCMinutes() === 10) {
			ctx.waitUntil(
				deleteExpiredCmsBundleRetentionPermits(cmsQueryDb(env), {
					limit: 1_000,
				}).then(
					(removed) => {
						if (removed > 0)
							console.info(
								"[cms-runtime] expired bundle retention permits removed",
								{
									removed,
								},
							);
					},
					(error) =>
						console.error(
							"[cms-runtime] bundle retention permit sweep failed:",
							error,
						),
				),
			);
		}
		const accountId = env.CF_ACCOUNT_ID;
		const r2Token = env.CLOUDFLARE_R2_API_TOKEN;
		if (!accountId || !r2Token) {
			console.error(
				"[cms-runtime] scheduled fanout misconfigured: missing CF_ACCOUNT_ID or CLOUDFLARE_R2_API_TOKEN",
			);
			return;
		}

		let bundles: TenantBundle[];
		try {
			bundles = await listActiveBundles(env);
		} catch (err) {
			console.error(
				"[cms-runtime] scheduled fanout bundle lookup failed:",
				err,
			);
			return;
		}

		let siteDrill: CmsSiteDrillIdentity | null = null;
		try {
			siteDrill = await readSiteDrillIdentity(env.RECOVERY_STORAGE);
		} catch (error) {
			console.error(
				"[cms-runtime] site restore drill configuration unreadable:",
				error,
			);
		}

		const counters = await runScheduledFanout(
			bundles,
			async (bundle, attempted) => {
				const slug = bundle.slug;
				const org = await lookupOrg(env, slug);
				if (!org) {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: no CMS org`,
					);
					return "skipped";
				}
				const pause = await fixedSiteCronPauseDecision(
					env.RECOVERY_STORAGE,
					{
						siteId: org.siteId,
						slug,
					},
					siteDrill,
				);
				if (pause.pause) {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: ${pause.reason}`,
					);
					return "skipped";
				}
				const restoreEpoch = await getCmsRestoreEpoch(cmsQueryDb(env), {
					siteId: org.siteId,
					slug,
				});
				if (restoreEpoch === null) {
					return "skipped";
				}

				await retainTenantBundles(
					env,
					cmsQueryDb(env),
					{
						siteId: org.siteId,
						slug,
						restoreEpoch,
					},
					ctx,
				);

				const tenantEntrypoint = getTenantEntrypoint(env, ctx, {
					invocation: "scheduled",
					accountId,
					r2Token,
					bundle,
					// Same deterministic derivation as the request path, so a cron
					// fanout that wins the loader cache miss bakes an identical env.
					internalAuthToken: await deriveTenantInternalAuthToken(
						env.CMS_INTERNAL_AUTH_TOKEN,
						slug,
						bundle.version,
						restoreEpoch,
					),
					humanAuthKey:
						org.humanAssertionBundleEtag === bundle.etag
							? await deriveTenantHumanAuthKey({
									sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
									siteId: org.siteId,
									slug,
									bundleEtag: bundle.etag,
								})
							: undefined,
					org,
					slug,
					restoreEpoch,
					// Off-request: there is no response to carry Server-Timing, so
					// this is a sink for the loader factory's own instrumentation.
					spans: {},
				}) as TenantScheduledFetcher;
				if (typeof tenantEntrypoint.scheduled !== "function") {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: tenant entrypoint has no scheduled handler`,
					);
					return "skipped";
				}

				// Cron pauses drain exact scheduled permits separately from shared nested work.
				const permitted = await runScheduledTenantWithPermit(
					cmsQueryDb(env),
					env.RECOVERY_STORAGE,
					{ siteId: org.siteId, slug, restoreEpoch },
					{
						ready: () => tenantEntrypoint.ready(),
						scheduled: (completed) => {
							attempted();
							return tenantEntrypoint.scheduled!(
								{
									cron: controller.cron,
									scheduledTime: controller.scheduledTime,
								} as ScheduledController,
								completed,
							);
						},
					},
					ctx,
				);
				if (!permitted.admitted) {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: scheduled write permit unavailable`,
					);
				} else {
					if (!permitted.value.ok) throw new Error(permitted.value.error);
					return "succeeded";
				}
				return "skipped";
			},
			(bundle, err) => {
				console.error(
					`[cms-runtime] scheduled fanout failed for ${bundle.slug}:`,
					err,
				);
			},
		);

		console.log(
			`[cms-runtime] scheduled fanout complete cron=${controller.cron} tenants=${bundles.length} attempted=${counters.attempted} succeeded=${counters.succeeded} skipped=${counters.skipped} failed=${counters.failed} durationMs=${Date.now() - startedAt}`,
		);
	},
} satisfies ExportedHandler<Env>;

export default {
	fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
		withCmsCoreStore(
			env,
			() => runtime.fetch(request, env, trackedCmsContext(ctx)),
			(promise) => ctx.waitUntil(promise),
			TRACKED_CLOSE_DELAY_MS,
			`${request.method} ${new URL(request.url).pathname}`,
		),
	scheduled: (
		controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	) =>
		withCmsCoreStore(
			env,
			() => runtime.scheduled(controller, env, trackedCmsContext(ctx)),
			(promise) => ctx.waitUntil(promise),
			TRACKED_CLOSE_DELAY_MS,
			`cron ${controller.cron}`,
		),
} satisfies ExportedHandler<Env>;

export { EmDashDB } from "./emdash-db";
