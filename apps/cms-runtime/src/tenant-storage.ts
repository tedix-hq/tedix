import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { staticAssetResponse } from "./static-assets";
import { imageTransformResponse } from "./tenant-media";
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
export { TenantR2, TenantSession } from "./tenant-r2-session";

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

export class TenantEmDashDB extends WorkerEntrypoint<
	Env,
	{ name: string; siteId: string; slug: string; restoreEpoch: number }
> {
	private withPermit<T>(run: () => Promise<T>): Promise<T> {
		return withSharedCmsRestorePermit(this.env, this.ctx.props, run);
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
