import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { staticAssetResponse } from "./static-assets";
import { imageTransformResponse, CF_API } from "./tenant-media";
import { imageRepresentationEtag } from "./tenant-public-cache";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";
import {
	type EmDashDBStub,
	type DoQueryResult,
	tenantDbQueryFamily,
	type DoQueryStatement,
} from "./emdash-db";
import { PLAIN_SELECT_PATTERN } from "./emdash-permits";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type {
	CollectionDeletionGuardInput,
	CollectionDeletionGuardResult,
} from "emdash";
import { r2RestHeaders } from "./r2-rest";

// ── Per-tenant RPC entrypoints ────────────────────────────────────
//
// Dynamic Workers can't yet receive native R2 bindings via the factory `env`,
// so media remains a WorkerEntrypoint stub.

export interface TenantCachedAssetProps {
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
