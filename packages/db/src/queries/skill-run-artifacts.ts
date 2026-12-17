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

import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { skillRunArtifacts as d1SkillRunArtifacts } from "../schema/cognitive";
import { artifactRunScope } from "./artifact-scope";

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
