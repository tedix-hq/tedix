/**
 * Skill workflow run artifacts — per-step outputs, errors, and timeline
 * entries produced by executable skill workflows.
 *
 * Served via MCP at `skill://{slug}/runs/{runId}/{path}`. Memory facts
 * keyed off the same URIs let brain feedback trace each fact back to the
 * exact step output that produced it; revoking a run cascades cleanly via
 * `DELETE FROM memory_facts WHERE source LIKE 'skill://.../{runId}/%'`.
 *
 * With a bucket, bodies over R2_BODY_THRESHOLD_BYTES (4 KiB) go to R2 with a
 * pointer row; smaller bodies stay inline. Without a bucket, the inline cap
 * is INLINE_THRESHOLD_BYTES (16 KiB) and larger bodies are refused.
 * Path is canonical within a run. Stable summary artifacts (for example
 * `timeline.json`) upsert in place, while durable execution evidence encodes
 * the native Cloudflare attempt in
 * `epochs/{epoch}/steps/{name}/{count}/attempts/{attempt}.json` so retries and
 * operator restarts remain individually inspectable. The `attempt` column
 * stays available for bounded filtering and legacy artifacts.
 */

import { type TenantScope, normalizeTenantScope } from "../tenant-scope";

import { isTransientD1ReadError } from "../utils/d1-retry";

import {
	and,
	asc,
	eq,
	exists,
	inArray,
	like,
	ne,
	notExists,
	notLike,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { getLogStores, type DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-workspaces";
import {
	type NewSkillRunArtifact,
	type SkillRunArtifact,
	skillRunArtifacts as d1SkillRunArtifacts,
	skillRuns as d1SkillRuns,
} from "../schema/cognitive";
import { chunkForBoundParams } from "../utils/batch";
import { mergeLogStoreRows, readLogStores } from "../utils/log-store";
import { sha256Hex } from "@tedix/worker-kit/crypto";

/** Control-plane lookup after a signed capability is verified; never authorizes access. */
export async function resolveRunArtifactTenantScope(
	db: DbQueryClient,
	runId: string,
): Promise<TenantScope | undefined> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const [runs, executions] = await db.batch([
		db
			.select({ organizationId: skillRuns.organizationId })
			.from(skillRuns)
			.where(eq(skillRuns.id, runId))
			.limit(1),
		db
			.select({
				organizationId: osGadgetExecutions.organizationId,
				workspaceId: osGadgetExecutions.workspaceId,
			})
			.from(osGadgetExecutions)
			.where(eq(osGadgetExecutions.id, runId))
			.limit(1),
	]);
	if (
		runs[0] &&
		executions[0] &&
		runs[0].organizationId !== executions[0].organizationId
	)
		throw new Error("Artifact parent scope conflict");
	return executions[0] ?? runs[0];
}

/** Artifact rows inherit ownership from the core run or gadget execution. */
function artifactRunScope(
	db: DbClient,
	scope: TenantScope,
	runId: string | SQLWrapper,
) {
	const runs = coreTable(db, d1SkillRuns);
	const executions = coreTable(db, d1OsGadgetExecutions);
	const runForId = (filter?: SQL) =>
		db
			.select({ id: runs.id })
			.from(runs)
			.where(and(eq(runs.id, runId), filter));
	const executionForId = (filter?: SQL) =>
		db
			.select({ id: executions.id })
			.from(executions)
			.where(and(eq(executions.id, runId), filter));
	const gadgetOwner = and(
		eq(executions.organizationId, scope.organizationId),
		scope.workspaceId === undefined
			? undefined
			: eq(executions.workspaceId, scope.workspaceId),
	);
	return or(
		and(
			exists(executionForId(gadgetOwner)),
			notExists(runForId(ne(runs.organizationId, scope.organizationId))),
		),
		scope.workspaceId === undefined
			? and(
					exists(runForId(eq(runs.organizationId, scope.organizationId))),
					notExists(executionForId()),
				)
			: undefined,
	);
}

const artifactInputRow = sql`(SELECT 1) AS artifact_input`;

async function ownsArtifactRun(
	db: DbClient,
	scope: TenantScope,
	runId: string,
): Promise<boolean> {
	const [row] = await db
		.select({ found: sql<number>`1`.as("found") })
		.from(artifactInputRow)
		.where(artifactRunScope(db, scope, runId));
	return row !== undefined;
}

async function readScopedArtifactStores(
	db: DbClient,
	scope: TenantScope,
	runId: string,
	read: (store: DbClient, ownership?: SQL) => Promise<SkillRunArtifact[]>,
): Promise<SkillRunArtifact[][]> {
	const stores = getLogStores(db);
	const readCore = (store: DbClient) =>
		read(
			store,
			artifactRunScope(
				store,
				scope,
				coreTable(store, d1SkillRunArtifacts).runId,
			),
		);
	if (!stores) return [await readCore(db)];
	// Log partitions only store the artifact run ID. Resolve ownership on core
	// before sending that single scoped ID to any partition.
	if (!(await ownsArtifactRun(db, scope, runId))) return [];
	return (await readLogStores(db, (store) =>
		store === stores.main ? readCore(store) : read(store),
	))!;
}

async function withArtifactReadRetry<T>(read: () => Promise<T>): Promise<T> {
	return withArtifactD1Retry("read", read);
}

/**
 * Retry an artifact operation on a transient D1 failure. Reads always qualify.
 * The only write that qualifies is the (run_id, path) upsert in
 * recordRunArtifact: replaying it stores the same bytes, and a replayed insert
 * that already committed hits the unique index and takes the update path.
 */
async function withArtifactD1Retry<T>(
	operation: "read" | "write",
	run: () => Promise<T>,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (error) {
			const seen = new Set<unknown>();
			let cause: unknown = error;
			let overloaded = false;
			for (
				let depth = 0;
				depth < 8 && cause instanceof Error && !seen.has(cause);
				depth++
			) {
				seen.add(cause);
				if (
					(/D1_ERROR/i.test(cause.message) &&
						/\boverloaded\b/i.test(cause.message)) ||
					isTransientD1ReadError(cause)
				)
					overloaded = true;
				cause = cause.cause;
			}
			if (!overloaded) throw error;
			if (attempt === 4) {
				throw new Error(
					`D1_OVERLOADED: artifact ${operation} failed after 5 attempts (15 seconds of backoff)`,
					{ cause: error },
				);
			}
			// Never replay a workflow tool or a non-idempotent write here.
			await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
		}
	}
}

/**
 * D1 caps bound parameters at 100 per statement. The batch readers below
 * combine the run-id IN() list with a handful of path predicates, so 50 ids
 * per chunk leaves comfortable headroom.
 */
const RUN_ID_CHUNK = 50;

/**
 * Merge chunked batch-read results back into the single-statement contract:
 * global `created_at ASC` (path as a deterministic tiebreak) with the caller's
 * limit applied across the whole merged set, not per chunk.
 */
function mergeChunkedArtifacts(
	rows: SkillRunArtifact[],
	limit?: number,
): SkillRunArtifact[] {
	rows.sort(
		(a, b) =>
			(a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
			a.path.localeCompare(b.path),
	);
	return limit === undefined ? rows : rows.slice(0, limit);
}

/** Anything bigger than this lives in R2, not D1. */
export const INLINE_THRESHOLD_BYTES = 16 * 1024;
/** With a bucket, bodies above this size are stored in R2, not in D1. */
export const R2_BODY_THRESHOLD_BYTES = 4 * 1024;

/**
 * Fail-soft digest. Artifact persistence must never fail a workflow, so a
 * digest failure degrades to an unhashed row (the pre-content-addressing shape)
 * rather than discarding the evidence itself.
 */
export async function sha256HexSafe(
	input: string | BufferSource,
): Promise<string | null> {
	try {
		return await sha256Hex(input);
	} catch {
		return null;
	}
}

export interface RecordArtifactInput {
	runId: string;
	path: string;
	value: unknown;
	mimeType?: string;
	outcome?: "pending" | "success" | "failure";
	attempt?: number;
	/**
	 * Hex SHA-256 of the stored bytes. Required for `r2Key` writes and raw-byte
	 * blobs — this layer never sees those bytes. Omit it for inline writes and
	 * the digest is computed here from the serialized payload.
	 */
	sha256?: string;
	r2Key?: string;
	/**
	 * Required when `r2Key` is supplied — caller must report the actual byte
	 * size of the R2 object so metrics + future UI are correct. Inline
	 * payloads compute this from the serialized string.
	 */
	sizeBytes?: number;
}

/**
 * Reject paths that would corrupt provenance keys, escape the run's
 * namespace, or shadow special files. Same rules apply to inline writes
 * and R2 spill — paths become `source = skill://.../runs/{id}/{path}`
 * URIs and stay there forever, so they must be canonical.
 */
export function validateArtifactPath(path: string): void {
	if (!path || path.length === 0) {
		throw new Error("SKILL_RUN_ARTIFACT_INVALID_PATH: path is empty");
	}
	if (path.length > 512) {
		throw new Error(
			`SKILL_RUN_ARTIFACT_INVALID_PATH: path exceeds 512 chars (${path.length})`,
		);
	}
	if (path.startsWith("/")) {
		throw new Error("SKILL_RUN_ARTIFACT_INVALID_PATH: leading slash");
	}
	if (path.includes("..")) {
		throw new Error("SKILL_RUN_ARTIFACT_INVALID_PATH: contains '..'");
	}
	if (path.includes("\\")) {
		throw new Error("SKILL_RUN_ARTIFACT_INVALID_PATH: contains backslash");
	}
	if (path.includes("://")) {
		throw new Error("SKILL_RUN_ARTIFACT_INVALID_PATH: contains URI scheme");
	}
	// Disallow nested SKILL.md (the skill's static SKILL.md lives at the
	// folder root and is served from skill_entries.files; runs/ subtree must
	// not shadow it at any depth).
	if (/(^|\/)SKILL\.md$/i.test(path)) {
		throw new Error("SKILL_RUN_ARTIFACT_INVALID_PATH: SKILL.md is reserved");
	}
	// Path-only — no query strings, no fragments.
	if (path.includes("?") || path.includes("#")) {
		throw new Error("SKILL_RUN_ARTIFACT_INVALID_PATH: contains '?' or '#'");
	}
}

/**
 * Persist a single artifact (pending, success, or failure). Idempotent on
 * (runId, path).
 * Whether a retry overwrites or remains distinct is an explicit path decision:
 * summaries reuse a path; per-attempt evidence includes its attempt in the path.
 *
 * Pass a bucket to upload the body before writing its pointer, or `r2Key` for
 * an existing upload. Without either, only bodies within the inline cap
 * are accepted.
 *
 * Every row is content-addressed: `sha256` is the digest of the exact stored
 * bytes. Inline writes are hashed here; R2/blob writes must supply the digest
 * because only the caller ever holds those bytes. A re-write of the same
 * (runId, path) replaces the row *and* its digest — the hash always describes
 * the bytes currently stored, which is what makes a mutable summary path
 * (`timeline.json`) verifiable and an immutable path
 * (`recordArtifactOnceForRun`) tamper-evident.
 */
export async function recordRunArtifact(
	db: DbClient,
	tenantScope: TenantScope,
	input: RecordArtifactInput,
	bucket?: R2Bucket,
): Promise<SkillRunArtifact> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	validateArtifactPath(input.path);
	const mimeType = input.mimeType ?? "application/json";
	const id = crypto.randomUUID();
	const attempt = input.attempt ?? 1;
	const outcome = input.outcome ?? "success";

	let contentInline: string | null = null;
	let contentR2Key: string | null = input.r2Key ?? null;
	let sizeBytes = 0;
	let sha256: string | null = input.sha256 ?? null;

	if (contentR2Key) {
		// Caller-reported size is mandatory when spilling to R2. Without it,
		// metrics ("how big is this run's output?"), context-budget hints
		// for tenants, and future UI all silently report 0.
		if (typeof input.sizeBytes !== "number" || input.sizeBytes < 0) {
			throw new Error(
				"SKILL_RUN_ARTIFACT_MISSING_SIZE: r2Key requires explicit sizeBytes (non-negative integer).",
			);
		}
		sizeBytes = input.sizeBytes;
	} else {
		const serialized =
			mimeType === "application/json"
				? JSON.stringify(input.value)
				: typeof input.value === "string"
					? input.value
					: JSON.stringify(input.value);
		sizeBytes = new TextEncoder().encode(serialized).byteLength;
		if (!bucket && sizeBytes > INLINE_THRESHOLD_BYTES) {
			throw new Error(
				`SKILL_RUN_ARTIFACT_TOO_LARGE: ${sizeBytes} bytes for ${input.path} exceeds inline cap (${INLINE_THRESHOLD_BYTES}); upload to R2 and pass r2Key.`,
			);
		}
		contentInline = serialized;
		// Content-address the exact bytes about to be stored. Callers that hold
		// the bytes themselves (R2 spill, raw blobs) hash upstream and pass
		// `sha256` in; this is the fallback that makes every inline write
		// verifiable without touching a single call site.
		sha256 ??= await sha256HexSafe(serialized);
		if (bucket && sizeBytes > R2_BODY_THRESHOLD_BYTES) {
			if (
				!(await withArtifactReadRetry(() =>
					ownsArtifactRun(db, tenantScope, input.runId),
				))
			) {
				throw new Error("Artifact run is outside the tenant scope");
			}
			contentR2Key = `${input.runId}/bodies/${id}`;
			await bucket.put(contentR2Key, serialized, {
				httpMetadata: { contentType: mimeType },
				customMetadata: {
					runId: input.runId,
					path: input.path,
					...(sha256 ? { sha256 } : {}),
				},
			});
			contentInline = null;
		}
	}

	const row: NewSkillRunArtifact = {
		id,
		runId: input.runId,
		path: input.path,
		mimeType,
		sizeBytes,
		contentInline,
		contentR2Key,
		sha256,
		attempt,
		outcome,
	};

	const ownership = artifactRunScope(db, tenantScope, skillRunArtifacts.runId);
	const findExisting = () =>
		withArtifactReadRetry(async () => {
			const [existing] = await db
				.select({ id: skillRunArtifacts.id })
				.from(skillRunArtifacts)
				.where(
					and(
						eq(skillRunArtifacts.runId, input.runId),
						eq(skillRunArtifacts.path, input.path),
						ownership,
					),
				)
				.limit(1);
			return existing;
		});
	const updateExisting = async (existingId: string) => {
		const [updated] = await withArtifactD1Retry("write", () =>
			db
				.update(skillRunArtifacts)
				.set({
					mimeType: row.mimeType,
					sizeBytes: row.sizeBytes,
					contentInline: row.contentInline,
					contentR2Key: row.contentR2Key,
					sha256: row.sha256,
					attempt: row.attempt,
					outcome: row.outcome,
				})
				.where(and(eq(skillRunArtifacts.id, existingId), ownership))
				.returning(),
		);
		if (!updated) throw new Error("Artifact run is outside the tenant scope");
		return updated;
	};
	const existing = await findExisting();
	if (existing) return updateExisting(existing.id);

	const postgres = coreStore(db) === "postgres";
	try {
		const [created] = await withArtifactD1Retry("write", () =>
			db
				.insert(skillRunArtifacts)
				.select(
					db
						.select({
							id: sql<string>`${row.id}`.as("id"),
							runId: sql<string>`${row.runId}`.as("run_id"),
							path: sql<string>`${row.path}`.as("path"),
							mimeType: sql<string>`${mimeType}`.as("mime_type"),
							sizeBytes: (postgres
								? sql<number>`${sizeBytes}::bigint`
								: sql<number>`${sizeBytes}`
							).as("size_bytes"),
							contentInline: sql<string | null>`${contentInline}`.as(
								"content_inline",
							),
							contentR2Key: sql<string | null>`${contentR2Key}`.as(
								"content_r2_key",
							),
							sha256: sql<string | null>`${sha256}`.as("sha256"),
							attempt: (postgres
								? sql<number>`${attempt}::bigint`
								: sql<number>`${attempt}`
							).as("attempt"),
							outcome: sql<typeof outcome>`${outcome}`.as("outcome"),
							createdAt: (postgres
								? sql<string>`to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`
								: sql<string>`CURRENT_TIMESTAMP`
							).as("created_at"),
						})
						.from(artifactInputRow)
						.where(artifactRunScope(db, tenantScope, input.runId)),
				)
				.returning(),
		);
		if (!created) throw new Error("Artifact run is outside the tenant scope");
		return created;
	} catch (error) {
		// A concurrent writer saved the path between the read and insert.
		if (!isUniqueConstraintError(error)) throw error;
		const raced = await findExisting();
		if (!raced) throw error;
		return updateExisting(raced.id);
	}
}

function isUniqueConstraintError(error: unknown): boolean {
	for (let current = error, depth = 0; current && depth < 4; depth++) {
		const message =
			current instanceof Error ? current.message : String(current);
		if (
			/UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(
				message,
			) ||
			(current as { code?: unknown }).code === "23505"
		)
			return true;
		current = current instanceof Error ? current.cause : undefined;
	}
	return false;
}

/** Read one artifact by (runId, path). Returns null if not found. */
export async function getRunArtifact(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	path: string,
): Promise<SkillRunArtifact | null> {
	const scope = normalizeTenantScope(tenantScope);
	const pages = await withArtifactReadRetry(() =>
		readScopedArtifactStores(db, scope, runId, (store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			return store
				.select()
				.from(artifacts)
				.where(
					and(eq(artifacts.runId, runId), eq(artifacts.path, path), ownership),
				)
				.limit(1);
		}),
	);
	return mergeLogStoreRows(pages, { limit: 1 })[0] ?? null;
}

/** List all artifacts for a run, ordered by createdAt. */
export async function listRunArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
): Promise<SkillRunArtifact[]> {
	const scope = normalizeTenantScope(tenantScope);
	const pages = await readScopedArtifactStores(
		db,
		scope,
		runId,
		(store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			return store
				.select()
				.from(artifacts)
				.where(and(eq(artifacts.runId, runId), ownership))
				.orderBy(asc(artifacts.createdAt));
		},
	);
	return mergeLogStoreRows(pages, { compare: compareArtifactOrder });
}

/** Bounded artifact page for agent/API inventory surfaces. */
export async function listRunArtifactsPage(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	options?: { limit?: number; offset?: number },
): Promise<SkillRunArtifact[]> {
	const scope = normalizeTenantScope(tenantScope);
	const limit = Math.min(Math.max(options?.limit ?? 201, 1), 2_001);
	const offset = Math.max(options?.offset ?? 0, 0);
	const merged = getLogStores(db) !== undefined;
	const pages = await readScopedArtifactStores(
		db,
		scope,
		runId,
		(store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			return store
				.select()
				.from(artifacts)
				.where(and(eq(artifacts.runId, runId), ownership))
				.orderBy(asc(artifacts.createdAt), asc(artifacts.path))
				.limit(merged ? Math.min(limit + offset, 2_001) : limit)
				.offset(merged ? 0 : offset);
		},
	);
	return merged
		? mergeLogStoreRows(pages, { compare: compareArtifactOrder, limit, offset })
		: (pages[0] ?? []);
}

function compareArtifactOrder(a: SkillRunArtifact, b: SkillRunArtifact) {
	return (
		(a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
		a.path.localeCompare(b.path)
	);
}

/** Bounded batch variant of listRunOperationalArtifacts. */
export async function listRunOperationalArtifactsForRuns(
	db: DbClient,
	tenantScope: TenantScope,
	runIds: string[],
	limit = 5_000,
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	if (runIds.length === 0) return [];
	const boundedLimit = Math.min(Math.max(limit, 1), 10_000);
	const rows: SkillRunArtifact[] = [];
	for (const chunk of chunkForBoundParams([...new Set(runIds)], RUN_ID_CHUNK)) {
		rows.push(
			...(await db
				.select()
				.from(skillRunArtifacts)
				.where(
					and(
						inArray(skillRunArtifacts.runId, chunk),
						artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
						or(
							like(skillRunArtifacts.path, "steps/%"),
							like(skillRunArtifacts.path, "epochs/%/steps/%"),
							eq(skillRunArtifacts.path, "timeline.json"),
							eq(skillRunArtifacts.path, "manifest.json"),
						),
					),
				)
				.orderBy(asc(skillRunArtifacts.createdAt))
				.limit(boundedLimit)),
		);
	}
	return mergeChunkedArtifacts(rows, boundedLimit);
}

/** Read only the small operational records used by agent run inspection. */
export async function listRunOperationalArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	limit = 2_001,
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	return db
		.select()
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
				or(
					like(skillRunArtifacts.path, "steps/%"),
					like(skillRunArtifacts.path, "epochs/%/steps/%"),
					like(skillRunArtifacts.path, "controls/%"),
					like(skillRunArtifacts.path, "epochs/%/controls/%"),
					like(skillRunArtifacts.path, "epochs/%/manifest.json"),
					like(skillRunArtifacts.path, "epochs/%/manifests/%"),
					eq(skillRunArtifacts.path, "timeline.json"),
					eq(skillRunArtifacts.path, "manifest.json"),
				),
			),
		)
		.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
		.limit(Math.min(Math.max(limit, 1), 2_001));
}

function stepPathPredicate(db: DbClient) {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	return or(
		like(skillRunArtifacts.path, "steps/%"),
		like(skillRunArtifacts.path, "epochs/%/steps/%"),
	);
}

export type WorkflowStepArtifactKind =
	| "attempt"
	| "rollback"
	| "tool_call"
	| "sleep"
	| "sleep_until"
	| "wait_for_event"
	| "other";

export interface WorkflowArtifactPageOptions {
	limit?: number;
	offset?: number;
	stepName?: string;
	kind?: WorkflowStepArtifactKind;
	attempt?: number;
}

function stepNamePathPredicate(db: DbClient, stepName: string | undefined) {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	if (!stepName) return undefined;
	// The runtime escapes dots because the shared artifact path validator rejects
	// every `..` sequence. Keep SQL-first filtering byte-identical to that
	// canonical path component; exact parsed-name filtering remains authoritative.
	const encoded = `x:${encodeURIComponent(stepName).replaceAll(".", "%2E")}`;
	// encodeURIComponent deliberately leaves *, ?, and brackets in a few edge
	// cases. Skip the GLOB optimization for those names; the API's exact parsed
	// record filter remains authoritative.
	if (/[*?[\]]/.test(encoded)) return undefined;
	if (coreStore(db) === "postgres") {
		const component = encoded.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
		return or(
			sql`starts_with(${skillRunArtifacts.path}, ${`steps/${encoded}/`})`,
			sql`${skillRunArtifacts.path} ~ ${`^epochs/.*/steps/${component}/`}`,
		);
	}
	return or(
		sql`${skillRunArtifacts.path} GLOB ${`steps/${encoded}/*`}`,
		sql`${skillRunArtifacts.path} GLOB ${`epochs/*/steps/${encoded}/*`}`,
	);
}

function stepKindPathPredicate(
	db: DbClient,
	kind: WorkflowStepArtifactKind | undefined,
) {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	if (!kind || kind === "other") return undefined;
	if (kind === "tool_call") {
		return like(skillRunArtifacts.path, "%/calls/%");
	}
	if (kind === "attempt") {
		return and(
			like(skillRunArtifacts.path, "%/attempts/%"),
			notLike(skillRunArtifacts.path, "%/calls/%"),
			notLike(skillRunArtifacts.path, "%/rollback.json"),
		);
	}
	if (kind === "rollback") {
		return or(
			like(skillRunArtifacts.path, "%/rollback.json"),
			like(skillRunArtifacts.path, "%/rollbacks/%"),
		);
	}
	const leaf =
		kind === "sleep"
			? "sleep.json"
			: kind === "sleep_until"
				? "sleepUntil.json"
				: "waitForEvent.json";
	return like(skillRunArtifacts.path, `%/${leaf}`);
}

/** Bounded step records excluding nested MCP call receipts. */
export async function listRunWorkflowStepArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	options: WorkflowArtifactPageOptions = {},
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	const structured = and(
		stepPathPredicate(db),
		stepNamePathPredicate(db, options.stepName),
		stepKindPathPredicate(db, options.kind),
		options.kind === "tool_call"
			? like(skillRunArtifacts.path, "%/calls/%")
			: notLike(skillRunArtifacts.path, "%/calls/%"),
	);
	return db
		.select()
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
				structured,
			),
		)
		.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
		.limit(Math.min(Math.max(options.limit ?? 500, 1), 501))
		.offset(Math.max(options.offset ?? 0, 0));
}

/** Bounded MCP call receipts selected in SQL before any inline/R2 parsing. */
export async function listRunWorkflowCallArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	options: WorkflowArtifactPageOptions = {},
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	return db
		.select()
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
				and(
					stepPathPredicate(db),
					like(skillRunArtifacts.path, "%/calls/%"),
					stepNamePathPredicate(db, options.stepName),
					options.attempt
						? eq(skillRunArtifacts.attempt, options.attempt)
						: undefined,
				),
			),
		)
		.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
		.limit(Math.min(Math.max(options.limit ?? 500, 1), 501))
		.offset(Math.max(options.offset ?? 0, 0));
}

/** Batch-read one canonical artifact path across already-scoped run ids. */
export async function listRunArtifactsForRunsByPath(
	db: DbClient,
	tenantScope: TenantScope,
	runIds: string[],
	path: string,
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	if (runIds.length === 0) return [];
	validateArtifactPath(path);
	const rows: SkillRunArtifact[] = [];
	for (const chunk of chunkForBoundParams([...new Set(runIds)], RUN_ID_CHUNK)) {
		rows.push(
			...(await db
				.select()
				.from(skillRunArtifacts)
				.where(
					and(
						inArray(skillRunArtifacts.runId, chunk),
						artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
						eq(skillRunArtifacts.path, path),
					),
				)
				.orderBy(asc(skillRunArtifacts.createdAt))),
		);
	}
	return mergeChunkedArtifacts(rows);
}

/** Executed, compatible-resume, and fail-closed runtime observations. */
export async function listRunWorkflowRuntimeObservationsForRuns(
	db: DbClient,
	tenantScope: TenantScope,
	runIds: string[],
	limit = 10_000,
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	if (runIds.length === 0) return [];
	const boundedLimit = Math.min(Math.max(limit, 1), 10_000);
	const rows: SkillRunArtifact[] = [];
	for (const chunk of chunkForBoundParams([...new Set(runIds)], RUN_ID_CHUNK)) {
		rows.push(
			...(await db
				.select()
				.from(skillRunArtifacts)
				.where(
					and(
						inArray(skillRunArtifacts.runId, chunk),
						artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
						or(
							like(skillRunArtifacts.path, "epochs/%/manifests/%.json"),
							like(
								skillRunArtifacts.path,
								"epochs/%/runtime-compatible/%.json",
							),
							like(skillRunArtifacts.path, "epochs/%/runtime-drift/%.json"),
						),
					),
				)
				.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
				.limit(boundedLimit)),
		);
	}
	return mergeChunkedArtifacts(rows, boundedLimit);
}

/**
 * Cascade-delete all artifacts for a run. Called by `revoke_skill_run` after
 * the run is canceled and its derived facts/muscles are torn down.
 */
export async function deleteRunArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
): Promise<number> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	const deleted = await db
		.delete(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
			),
		)
		.returning({ id: skillRunArtifacts.id });
	return deleted.length;
}

/** Full inline timeline for a tenant-scoped run. */
export async function listRunTimelineArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	executionEpoch: number,
): Promise<SkillRunArtifact[]> {
	const scope = normalizeTenantScope(tenantScope);
	const pages = await readScopedArtifactStores(
		db,
		scope,
		runId,
		(store, ownership) => {
			const artifacts = coreTable(store, d1SkillRunArtifacts);
			return store
				.select()
				.from(artifacts)
				.where(
					and(
						eq(artifacts.runId, runId),
						like(artifacts.path, `timeline/epochs/${executionEpoch}/%`),
						ownership,
					),
				)
				.orderBy(asc(artifacts.createdAt), asc(artifacts.path));
		},
	);
	return mergeLogStoreRows(pages, { compare: compareArtifactOrder });
}
