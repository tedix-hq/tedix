import { THEME_PREVIEW_DATABASE_NAME } from "./theme-preview-sqlite";
import { WorkerEntrypoint } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { type EmDashDBStub, type DoQueryStatement } from "./emdash-db";
import type { Env } from "./env";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";
import { CF_API } from "./tenant-media";
import { r2RestHeaders } from "./r2-rest";
import { isMarketingHost, marketingResponse } from "./marketing";
import { withCmsCoreStore } from "./core-store";

export interface ThemePreviewProps {
	siteId: string;
	slug: string;
	restoreEpoch: number;
	expiresAt: string;
	bucketName: string;
}

export class ThemePreviewDatabase extends WorkerEntrypoint<
	Env,
	ThemePreviewProps & { databaseName: string }
> {
	private stub() {
		if (Date.parse(this.ctx.props.expiresAt) <= Date.now())
			throw new Error("Theme candidate expired");
		if (!THEME_PREVIEW_DATABASE_NAME.test(this.ctx.props.databaseName))
			throw new Error("Not a disposable theme preview database");
		return durableObjectStubByName(
			this.env.DB_DO,
			this.env,
			this.ctx.props.databaseName,
		) as unknown as EmDashDBStub;
	}
	async query(sql: string, params?: unknown[], opts?: { bookmark?: string }) {
		return this.stub().query(sql, params, opts);
	}
	async batchQuery(
		statements: DoQueryStatement[],
		opts?: { bookmark?: string },
	) {
		return this.stub().batchQuery(statements, opts);
	}
}

/** No write/list surface and no credentials are exposed to the candidate. */
export class ThemePreviewMedia extends WorkerEntrypoint<
	Env,
	ThemePreviewProps
> {
	async get(key: string) {
		if (Date.parse(this.ctx.props.expiresAt) <= Date.now())
			throw new Error("Theme candidate expired");
		return withSharedCmsRestorePermit(this.env, this.ctx.props, async () => {
			const response = await fetch(
				`${CF_API}/accounts/${this.env.CF_ACCOUNT_ID}/r2/buckets/${this.ctx.props.bucketName}/objects/${encodeURIComponent(key)}`,
				{
					headers: r2RestHeaders(
						this.env.CLOUDFLARE_R2_API_TOKEN,
						this.env.CF_R2_JURISDICTION,
					),
				},
			);
			if (response.status === 404) return null;
			if (!response.ok)
				throw new Error(`Preview media read failed: ${response.status}`);
			const bytes = await response.arrayBuffer();
			return {
				body: new Blob([bytes]).stream(),
				size: bytes.byteLength,
				httpEtag: response.headers.get("etag") ?? "",
				httpMetadata: {
					contentType: response.headers.get("content-type") ?? undefined,
				},
			};
		});
	}
}

/** Serve the marketing theme's public catalog reads in-process. */
export class ThemePreviewOutbound extends WorkerEntrypoint<
	Env,
	ThemePreviewProps
> {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (
			Date.parse(this.ctx.props.expiresAt) > Date.now() &&
			(request.method === "GET" || request.method === "HEAD") &&
			this.ctx.props.slug === this.env.MARKETING_SITE_SLUG &&
			url.protocol === "https:" &&
			!url.port &&
			isMarketingHost(url.hostname, this.env) &&
			url.pathname.startsWith("/api/catalog/")
		) {
			// Forward only the URL and method, without tenant-supplied headers.
			const read = new Request(url, { method: request.method });
			const response = await withSharedCmsRestorePermit(
				this.env,
				this.ctx.props,
				() =>
					withCmsCoreStore(
						this.env,
						() => marketingResponse(read, this.env),
						(promise) => this.ctx.waitUntil(promise),
					),
			);
			if (response) return response;
		}
		return new Response("Theme preview has no network access", { status: 403 });
	}
}

/** Astro can use a session, but a preview never reads or persists a live one. */
export class ThemePreviewSession extends WorkerEntrypoint<Env> {
	async get(_key: string): Promise<null> {
		return null;
	}
	async put(_key: string, _value: string): Promise<void> {}
	async delete(_key: string): Promise<void> {}
}
