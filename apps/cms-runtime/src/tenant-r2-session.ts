import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { r2RestHeaders } from "./r2-rest";
import { CF_API } from "./tenant-media";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";

/**
 * Dynamic Workers can't receive native R2 bindings via the factory `env`,
 * so this entrypoint proxies tenant media through Cloudflare's R2 REST API.
 * EmDash uses streams for site transfer; keep reads and writes streaming so
 * a package's media does not have to fit in Worker memory.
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
		// An RPC can outlive the loader's fetch permit, so writes hold their own.
		return withSharedCmsRestorePermit(this.env, this.ctx.props, run);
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
		await withSharedCmsRestorePermit(this.env, this.ctx.props, () =>
			this.env.SESSION.put(`${this.ctx.props.slug}:${key}`, value, opts),
		);
	}
	async delete(key: string): Promise<void> {
		await withSharedCmsRestorePermit(this.env, this.ctx.props, () =>
			this.env.SESSION.delete(`${this.ctx.props.slug}:${key}`),
		);
	}
}
