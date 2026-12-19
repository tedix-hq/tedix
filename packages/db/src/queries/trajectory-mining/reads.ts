import {
	and,
	desc,
	eq,
	exists,
	gte,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore, likeText } from "../../core-store/dialect";
import { apps as d1Apps } from "../../schema/apps";
import {
	skillEntries as d1SkillEntries,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";
import { tediRuntimeEvents as d1TediRuntimeEvents } from "../../schema/runtime-event-ledgers";
import { tediRationaleRecords as d1TediRationaleRecords } from "../../schema/rationale-records";
import { appTools as d1AppTools } from "../../schema/tools";
import {
	type ExistingSkillForDedupe,
	type ToolNameResolution,
	TRAJECTORY_MINED_TAG,
} from "./proposals";
import type { LinkedEpisodeRecord } from "./refs";

export interface ListLinkedSuccessfulEpisodesOptions {
	orgId: string;
	tediId?: string;
	/** ISO 8601 lower bound on `created_at`. */
	since: string;
	limit?: number;
}

/**
 * WS1 evidence-linked, PROVEN-successful episodes: `outcome_status='success'`,
 * `proof_ref` present, `run_id` + `tool_call_refs` present. These rows are the
 * miner's only input — unproven or unlinked work never seeds a skill.
 *
 * Corroboration gate (mining fail-closes; the rationale record itself stays
 * valid): a proof_ref derived from the record's own runId is SELF-ATTESTED —
 * the writer supplied the runId it then "proved" with. Support-set
 * qualification therefore requires independent execution evidence:
 * - skill-workflow runIds must have a `skill_runs` row that COMPLETED;
 * - any other runId must be corroborated by the runtime event ledger —
 *   run-scoped `tedi_runtime_events` rows written by the runtime for the same
 *   tedi/org/run. Fabricated runIds have neither and never reach support >= 3.
 */
export async function listLinkedSuccessfulEpisodes(
	db: DbClient,
	options: ListLinkedSuccessfulEpisodesOptions,
): Promise<LinkedEpisodeRecord[]> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const tediRuntimeEvents = coreTable(db, d1TediRuntimeEvents);
	const tediRationaleRecords = coreTable(db, d1TediRationaleRecords);
	const conditions = [
		eq(tediRationaleRecords.orgId, options.orgId),
		eq(tediRationaleRecords.outcomeStatus, "success"),
		isNotNull(tediRationaleRecords.proofRef),
		isNotNull(tediRationaleRecords.runId),
		isNotNull(tediRationaleRecords.toolCallRefs),
		// A rationale stamped success at dispatch time is not execution proof.
		// For canonical skill workflow runs, require the durable run itself to
		// have completed. Any other runId must exist in the runtime event
		// ledger (self-attested run ids fail closed for mining only). The
		// tedi-scoped correlation rides idx_tedi_runtime_events_run.
		or(
			eq(skillRuns.status, "completed"),
			and(
				isNull(skillRuns.id),
				exists(
					db
						.select({ one: sql`1` })
						.from(tediRuntimeEvents)
						.where(
							and(
								eq(tediRuntimeEvents.tediId, tediRationaleRecords.tediId),
								eq(tediRuntimeEvents.runId, tediRationaleRecords.runId),
								eq(
									tediRuntimeEvents.organizationId,
									tediRationaleRecords.orgId,
								),
							),
						),
				),
			),
		),
		gte(tediRationaleRecords.createdAt, options.since),
	];
	if (options.tediId) {
		conditions.push(eq(tediRationaleRecords.tediId, options.tediId));
	}
	const rows = await db
		.select({
			runId: tediRationaleRecords.runId,
			toolCallRefs: tediRationaleRecords.toolCallRefs,
		})
		.from(tediRationaleRecords)
		.leftJoin(
			skillRuns,
			and(
				eq(skillRuns.id, tediRationaleRecords.runId),
				eq(skillRuns.organizationId, tediRationaleRecords.orgId),
			),
		)
		.where(and(...conditions))
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(Math.min(options.limit ?? 500, 2000));
	return rows;
}

/**
 * Existing skills relevant to the dedupe check: any org skill with a toolIds
 * sequence, plus every trajectory-tagged row regardless of toolIds (covers
 * archived/rejected mined proposals).
 */
export async function listSkillsForTrajectoryDedupe(
	db: DbClient,
	orgId: string,
): Promise<ExistingSkillForDedupe[]> {
	const skillEntries = coreTable(db, d1SkillEntries);
	return db
		.select({
			id: skillEntries.id,
			title: skillEntries.title,
			toolIds: skillEntries.toolIds,
			tags: skillEntries.tags,
			lifecycleState: skillEntries.lifecycleState,
		})
		.from(skillEntries)
		.where(
			and(
				eq(skillEntries.organizationId, orgId),
				or(
					isNotNull(skillEntries.toolIds),
					likeText(
						db,
						coreStore(db) === "postgres"
							? sql`${skillEntries.tags}::text`
							: skillEntries.tags,
						`%${TRAJECTORY_MINED_TAG}%`,
					),
				),
			),
		);
}

/**
 * Resolve mined runtime tool names against `app_tools.tool_id`. Only
 * UNAMBIGUOUS names map; missing and multi-app names are returned explicitly
 * so proposal creation can refuse them instead of persisting raw names.
 */
export async function resolveToolNamesToAppToolIds(
	db: DbClient,
	toolNames: readonly string[],
): Promise<ToolNameResolution> {
	const apps = coreTable(db, d1Apps);
	const appTools = coreTable(db, d1AppTools);
	const unique = [...new Set(toolNames)].filter(Boolean);
	if (unique.length === 0) {
		return { toolIdByName: new Map(), unresolved: [], ambiguous: [] };
	}
	const parsed = unique.map((runtimeName) => {
		const dot = runtimeName.lastIndexOf(".");
		if (dot <= 0 || dot === runtimeName.length - 1) {
			return { runtimeName, method: runtimeName, namespace: null };
		}
		return {
			runtimeName,
			method: runtimeName.slice(dot + 1),
			namespace: runtimeName.slice(0, dot),
		};
	});
	const methods = [...new Set(parsed.map((item) => item.method))];
	const rows = await db
		.select({ id: appTools.id, toolId: appTools.toolId, appSlug: apps.slug })
		.from(appTools)
		.innerJoin(apps, eq(appTools.appId, apps.id))
		.where(inArray(appTools.toolId, methods));
	const mapping = new Map<string, string>();
	const unresolved: string[] = [];
	const ambiguous: string[] = [];
	for (const item of parsed) {
		const candidates = item.namespace
			? new Set([
					item.namespace,
					item.namespace.replaceAll("_", "-"),
					`${item.namespace.replaceAll("_", "-")}-tedix`,
				])
			: null;
		const matches = rows.filter(
			(row) =>
				row.toolId === item.method &&
				(!candidates || candidates.has(row.appSlug)),
		);
		if (matches.length === 1) {
			mapping.set(item.runtimeName, matches[0]!.id);
		} else if (matches.length === 0) {
			unresolved.push(item.runtimeName);
		} else {
			ambiguous.push(item.runtimeName);
		}
	}
	return {
		toolIdByName: mapping,
		unresolved: unresolved.sort(),
		ambiguous: ambiguous.sort(),
	};
}
