import { type TenantScope, normalizeTenantScope } from "../tenant-scope";

import { isUniqueConstraintError } from "../utils/unique-constraint";

import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreStore } from "../core-store/dialect";
import { coreTable } from "../core-store/client";
import {
	type NewSkillRunArtifact,
	type SkillRunArtifact,
	skillRunArtifacts as d1SkillRunArtifacts,
} from "../schema/cognitive";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	artifactInputRow,
	artifactRunScope,
	ownsArtifactRun,
	withArtifactD1Retry,
	withArtifactReadRetry,
} from "./artifact-scope";

/**
 * Merge chunked batch-read results back into the single-statement contract:
 * global `created_at ASC` (path as a deterministic tiebreak) with the caller's
 * limit applied across the whole merged set, not per chunk.
 */
export function mergeChunkedArtifacts(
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
