import {
	type BillingReadPosition,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";
import { cmsQueryDb } from "./core-store";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import { PublicRestorePermits } from "./public-restore-permits";
import {
	executePublishedFallback,
	publishedFallback,
	type PublishedFallbackCommand,
	type PublishedFallbackResult,
} from "./published-fallback";
import { EmDashDB as EmdashSqlDB } from "@emdash-cms/cloudflare/db/do-sql";
import { type CmsPitrSelfTestReceipt } from "./cms-pitr-self-test-workflow";
import { type CmsSiteRestoreIdentity } from "./cms-site-restore-receipt";
import type { CmsRestoreFenceIdentity } from "./tenant-restore-permit-queries";
import type {
	CollectionDeletionGuardInput,
	CollectionDeletionGuardResult,
} from "emdash";
import { rotateCmsSitePageCacheRevision } from "@tedix/db/queries/cms-sites/cache-revision";
import {
	nativePageBodyChange,
	nativePageBucket,
	nativePageUpdateId,
	nativePageRevisionInsertId,
} from "./native-page-cache";
import * as preview from "./emdash-theme-preview";
import * as permits from "./emdash-permits";
import type { PermitContext } from "./emdash-permits";
import {
	pageCacheEffect,
	tenantDbQueryFamily,
	type DoQueryResult,
	type DoQueryStatement,
} from "./emdash-db-sql";
import * as siteDrill from "./emdash-site-drill";
import {
	siteDrillEnv,
	type CmsSiteDrillDigestProof,
	type EmDashContext,
} from "./emdash-site-drill-identity";
import * as pitr from "./emdash-pitr-self-test";
import { closeCmsSiteRestoreFence } from "./emdash-site-restore-fence";
import {
	restartCmsSiteRestore,
	scheduleCmsSiteRestore,
} from "./emdash-site-restore-scheduling";
import { digestCmsRecoverySqlite } from "./emdash-digest";

export { tenantDbQueryFamily } from "./emdash-db-sql";
export type {
	DoQueryResult,
	DoQueryStatement,
	EmDashDBStub,
} from "./emdash-db-sql";

function databaseObject(ctx: DurableObjectState, env: unknown): EmDashContext {
	return { ctx, env: siteDrillEnv(env) };
}

/** Tenant data is the whole slug-named object. Delete its storage atomically
 * through the platform API; dropping tables individually violates foreign keys. */
export class EmDashDB extends EmdashSqlDB {
	async publishedFallback(
		slug: string,
		command: PublishedFallbackCommand,
	): Promise<PublishedFallbackResult> {
		if (
			this.ctx.id.toString() !==
			durableObjectIdFromName(
				siteDrillEnv(this.env).DB_DO,
				this.env,
				`published-fallback:${slug}`,
			).toString()
		)
			throw new Error("Published fallback object identity mismatch");
		const primary = (
			this.ctx.storage as DurableObjectStorage & { primary?: EmDashDB }
		).primary;
		if (primary) return primary.publishedFallback(slug, command);
		return this.ctx.storage.transactionSync(() =>
			executePublishedFallback(this.ctx.storage.sql, command),
		);
	}

	private async withPublishedFallbackInvalidation<T>(
		slug: string,
		run: () => Promise<T>,
	): Promise<T> {
		const token = crypto.randomUUID();
		const fallback = publishedFallback(siteDrillEnv(this.env), slug);
		await fallback.publishedFallback(slug, { action: "block", token });
		try {
			return await run();
		} finally {
			await fallback.publishedFallback(slug, { action: "unblock", token });
		}
	}

	get #permitContext(): PermitContext {
		return {
			...databaseObject(this.ctx, this.env),
			databasePermits: this.databasePermits,
			state: this.permitState,
		};
	}
	private readonly permitState: PermitContext["state"] = {
		databaseAdmission: Promise.resolve(),
		activeWrites: new Set(),
	};

	private withDatabasePermit<T>(
		identity: CmsRestoreFenceIdentity,
		run: () => Promise<T>,
		write = true,
	): Promise<T> {
		return permits.withDatabasePermit(
			this.#permitContext,
			identity,
			run,
			write,
		);
	}

	captureThemePreviewSnapshot(
		identity: CmsRestoreFenceIdentity,
	): Promise<DoQueryStatement[]> {
		return preview.captureThemePreviewSnapshot(
			this.ctx.storage,
			identity,
			(run) => this.withDatabasePermit(identity, run),
		);
	}

	initializeThemePreviewDatabase(
		name: string,
		statements: DoQueryStatement[],
	): Promise<void> {
		return preview.initializeThemePreviewDatabase(
			databaseObject(this.ctx, this.env),
			name,
			statements,
		);
	}

	themePreviewDatabaseInitialized(name: string): Promise<boolean> {
		return preview.themePreviewDatabaseInitialized(
			databaseObject(this.ctx, this.env),
			name,
		);
	}

	touchThemePreviewDatabase(name: string, expiresAt: number): Promise<void> {
		return preview.touchThemePreviewDatabase(
			databaseObject(this.ctx, this.env),
			name,
			expiresAt,
		);
	}

	deleteThemePreviewDatabase(name: string): Promise<void> {
		return preview.deleteThemePreviewDatabase(
			databaseObject(this.ctx, this.env),
			name,
		);
	}

	async alarm(): Promise<void> {
		if (preview.themePreviewCopyPresent(databaseObject(this.ctx, this.env)))
			await this.ctx.storage.deleteAll();
	}

	private databasePermits = new PublicRestorePermits();

	/** A public page is cached under the revision its request read before
	 * querying this object. Until a read follows a rotation, no cache entry can
	 * hold content older than the next write, so that write needs no rotation. */
	private pageCacheRotated = false;
	private pageCacheReadSinceRotation = false;
	private pageCacheLastTarget: number | undefined;

	private async withPageCacheInvalidation<
		T extends DoQueryResult | DoQueryResult[],
	>(
		identity: CmsRestoreFenceIdentity,
		statements: DoQueryStatement[],
		run: () => Promise<T>,
	): Promise<T> {
		const execute = () => this.withPageCacheRevision(identity, statements, run);
		return statements.some(
			(statement) => pageCacheEffect(this.ctx.storage, statement) === "content",
		)
			? this.withPublishedFallbackInvalidation(identity.slug, execute)
			: execute();
	}

	private async withPageCacheRevision<
		T extends DoQueryResult | DoQueryResult[],
	>(
		identity: CmsRestoreFenceIdentity,
		statements: DoQueryStatement[],
		run: () => Promise<T>,
	): Promise<T> {
		const statement = statements.length === 1 ? statements[0] : undefined;
		const entryId =
			statement && nativePageUpdateId(statement.sql, statement.params);
		const revisionEntryId =
			statement && nativePageRevisionInsertId(statement.sql, statement.params);
		const revisionInsert =
			revisionEntryId &&
			this.ctx.storage.sql
				.exec(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'revisions' AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND lower(tbl_name) = 'revisions')",
				)
				.toArray().length === 1;
		const nativeTable =
			entryId &&
			this.ctx.storage.sql
				.exec(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ec_pages' AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND lower(tbl_name) = 'ec_pages')",
				)
				.toArray().length === 1;
		const readEntry = () =>
			this.ctx.storage.sql
				.exec<Record<string, SqlStorageValue>>(
					"SELECT * FROM ec_pages WHERE id = ?",
					entryId!,
				)
				.toArray()[0];
		const before = nativeTable ? readEntry() : undefined;
		let results: DoQueryResult[] | undefined;
		try {
			const result = await run();
			results = Array.isArray(result) ? result : [result];
			return result;
		} finally {
			const effects = statements.map((statement, index) =>
				pageCacheEffect(this.ctx.storage, statement, results?.[index]),
			);
			if (effects.includes("read")) this.pageCacheReadSinceRotation = true;
			const entryBucket =
				results && revisionInsert
					? nativePageBucket(revisionEntryId!)
					: results && nativeTable && nativePageBodyChange(before, readEntry())
						? nativePageBucket(entryId!)
						: undefined;
			if (
				effects.includes("content") &&
				(!this.pageCacheRotated ||
					this.pageCacheReadSinceRotation ||
					this.pageCacheLastTarget !== entryBucket)
			) {
				this.pageCacheRotated = true;
				this.pageCacheReadSinceRotation = false;
				this.pageCacheLastTarget = entryBucket;
				try {
					await rotateCmsSitePageCacheRevision(
						cmsQueryDb(siteDrillEnv(this.env)),
						{ ...identity, revision: crypto.randomUUID(), entryBucket },
					);
				} catch (error) {
					this.pageCacheRotated = false;
					throw error;
				}
				console.info("[cms-runtime] page cache revision advanced", {
					tenant: identity.slug,
					statements: statements.map(({ sql, params }) => ({
						tableGroup: tenantDbQueryFamily(sql),
						parameterCount: params?.length ?? 0,
						multipleStatements: sql.includes(";"),
						schedulerHeartbeat:
							params?.includes("system:scheduler:last_completed_at") ?? false,
					})),
				});
			}
		}
	}

	runWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		run: () => Promise<void>,
	): Promise<void> {
		return permits.runWithRestorePermit(this.#permitContext, identity, run);
	}

	executeCollectionDeletionGuardWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		input: CollectionDeletionGuardInput,
	): Promise<CollectionDeletionGuardResult> {
		return permits.executeCollectionDeletionGuardWithRestorePermit(
			this.#permitContext,
			identity,
			input,
			() =>
				this.withPublishedFallbackInvalidation(identity.slug, () =>
					super.executeCollectionDeletionGuard(input),
				),
		);
	}

	queryWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		sql: string,
		params?: unknown[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult> {
		return permits.queryWithRestorePermit(
			this.#permitContext,
			identity,
			sql,
			params,
			opts,
			() =>
				this.withPageCacheInvalidation(identity, [{ sql, params }], () =>
					super.query(sql, params, opts),
				),
		);
	}

	batchQueryWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		statements: DoQueryStatement[],
		opts?: { bookmark?: string },
	): Promise<DoQueryResult[]> {
		return permits.batchQueryWithRestorePermit(
			this.#permitContext,
			identity,
			statements,
			opts,
			() =>
				this.withPageCacheInvalidation(identity, statements, () =>
					super.batchQuery(statements, opts),
				),
		);
	}

	readSiteDrillProof(): Promise<CmsSiteDrillDigestProof> {
		return siteDrill.readSiteDrillProof(databaseObject(this.ctx, this.env));
	}

	prepareSiteDrillMutation(): Promise<void> {
		return siteDrill.prepareSiteDrillMutation(
			databaseObject(this.ctx, this.env),
		);
	}

	scheduleSiteDrillRestore(): Promise<void> {
		return siteDrill.scheduleSiteDrillRestore(
			databaseObject(this.ctx, this.env),
		);
	}

	restartSiteDrill(): Promise<void> {
		return siteDrill.restartSiteDrill(databaseObject(this.ctx, this.env));
	}

	scheduleSiteDrillUndo(): Promise<void> {
		return siteDrill.scheduleSiteDrillUndo(databaseObject(this.ctx, this.env));
	}

	scheduleSiteDrillFinalRestore(): Promise<void> {
		return siteDrill.scheduleSiteDrillFinalRestore(
			databaseObject(this.ctx, this.env),
		);
	}

	preparePitrSelfTest(): Promise<void> {
		return pitr.preparePitrSelfTest(databaseObject(this.ctx, this.env));
	}

	restartPitrSelfTest(): Promise<void> {
		return pitr.restartPitrSelfTest(databaseObject(this.ctx, this.env));
	}

	readPitrSelfTestState(): Promise<"missing" | "before" | "after"> {
		return pitr.readPitrSelfTestState(databaseObject(this.ctx, this.env));
	}

	readPitrSelfTestReceiptState(): Promise<
		"missing" | CmsPitrSelfTestReceipt["state"]
	> {
		return pitr.readPitrSelfTestReceiptState(
			databaseObject(this.ctx, this.env),
		);
	}

	schedulePitrSelfTestUndo(): Promise<void> {
		return pitr.schedulePitrSelfTestUndo(databaseObject(this.ctx, this.env));
	}

	completePitrSelfTest(): Promise<void> {
		return pitr.completePitrSelfTest(databaseObject(this.ctx, this.env));
	}

	override async query(
		...args: Parameters<EmdashSqlDB["query"]>
	): ReturnType<EmdashSqlDB["query"]> {
		try {
			return await super.query(...args);
		} catch (error) {
			if (
				/(?:_emdash_fields|_emdash_block_types|_emdash_block_type_versions|_emdash_media_usage_[a-z_]+|ec_pages)/.test(
					args[0],
				)
			) {
				console.error("[cms-do] CMS schema query failed:", error);
			}
			throw error;
		}
	}

	/** Read-only operator RPC; only counts leave the site's store. */
	async billingReadCounts(from?: BillingReadPosition) {
		return countBillingReads(this.ctx.storage, from);
	}

	async deleteTenantData(): Promise<void> {
		const primary = (
			this.ctx.storage as DurableObjectStorage & {
				primary?: { deleteTenantData(): Promise<void> };
			}
		).primary;
		if (primary) return primary.deleteTenantData();
		await this.ctx.storage.deleteAll();
	}

	/** Rewind storage emptied by deprovision. The restart applies the restore and
	 * disconnects the caller, which then reads the result through a fresh stub. */
	async restoreTenantDataAt(timestamp: number): Promise<void> {
		const primary = (
			this.ctx.storage as DurableObjectStorage & {
				primary?: { restoreTenantDataAt(timestamp: number): Promise<void> };
			}
		).primary;
		if (primary) return primary.restoreTenantDataAt(timestamp);
		await this.ctx.storage.onNextSessionRestoreBookmark(
			await this.ctx.storage.getBookmarkForTime(timestamp),
		);
		this.ctx.abort();
	}

	/** Capture a PITR bookmark from the primary after proving CMS tables exist. */
	async captureRecoveryBookmark(): Promise<string | null> {
		const storage = this.ctx.storage as DurableObjectStorage & {
			primary?: { captureRecoveryBookmark(): Promise<string | null> };
		};
		if (storage.primary) return storage.primary.captureRecoveryBookmark();
		const present = storage.sql.exec(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'ec_%' OR name IN ('revisions', 'taxonomies', 'content_taxonomies', 'media', 'users', 'options')) LIMIT 1",
		);
		if (!present.toArray().length) return null;
		const bookmark = await storage.getCurrentBookmark();
		if (!bookmark) throw new Error("CMS recovery bookmark unavailable");
		return bookmark;
	}

	/** A primary-only SQLite/PITR pair. No tenant isolate receives this RPC. */
	async captureRecoverySnapshot(): Promise<{
		bookmark: string;
		databaseDigest: string;
	} | null> {
		const storage = this.ctx.storage as DurableObjectStorage & {
			primary?: {
				captureRecoverySnapshot(): Promise<{
					bookmark: string;
					databaseDigest: string;
				} | null>;
			};
		};
		if (storage.primary) return storage.primary.captureRecoverySnapshot();
		const result = await this.ctx.blockConcurrencyWhile(async () => {
			try {
				const present = storage.sql.exec(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'ec_%' OR name IN ('revisions', 'taxonomies', 'content_taxonomies', 'media', 'users', 'options')) LIMIT 1",
				);
				if (!present.toArray().length)
					return { ok: true as const, snapshot: null };
				const databaseDigest = digestCmsRecoverySqlite(storage.sql);
				let timeout: ReturnType<typeof setTimeout> | undefined;
				let bookmark: string;
				try {
					bookmark = await Promise.race([
						storage.getCurrentBookmark(),
						new Promise<never>((_resolve, reject) => {
							timeout = setTimeout(
								() => reject(new Error("CMS recovery bookmark timed out")),
								5_000,
							);
						}),
					]);
				} finally {
					if (timeout) clearTimeout(timeout);
				}
				if (!bookmark) throw new Error("CMS recovery bookmark unavailable");
				return {
					ok: true as const,
					snapshot: { bookmark, databaseDigest },
				};
			} catch (error) {
				// Throwing inside blockConcurrencyWhile resets the Durable Object.
				return { ok: false as const, error };
			}
		});
		if (!result.ok) throw result.error;
		return result.snapshot;
	}

	closeCmsSiteRestoreFence(input: CmsSiteRestoreIdentity): Promise<boolean> {
		return closeCmsSiteRestoreFence(this.#permitContext, input);
	}

	scheduleCmsSiteRestore(
		input: CmsSiteRestoreIdentity & {
			bookmark: string;
			expectedDatabaseDigest: string;
			direction: "target" | "undo";
		},
	): Promise<{ undoBookmark: string }> {
		return scheduleCmsSiteRestore(databaseObject(this.ctx, this.env), input);
	}

	restartCmsSiteRestore(
		input: CmsSiteRestoreIdentity & { direction: "target" | "undo" },
	): Promise<void> {
		return restartCmsSiteRestore(databaseObject(this.ctx, this.env), input);
	}
}
