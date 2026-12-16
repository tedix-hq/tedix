import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import {
	skillEntries as d1SkillEntries,
	skillRuns as d1SkillRuns,
	skillUsageEvents as d1SkillUsageEvents,
} from "../schema/cognitive";
import { DEFAULT_PACE_LAYER_POLICY } from "../schema/control-plane";
import { chunkForBoundParams } from "../utils/batch";
import { hasBlockingSkillUser } from "./cognitive/skill-users";
import { freshReadMarkExists, unusedReportNote } from "./read-marks";
import { paceLayerForLifecycle, skillPolicyKnob } from "./skill-pace-layer";

/** Days an eligible draft survives before the TTL sweep archives it. */
const SKILL_DRAFT_TTL_DAYS = 14;
const FLOW_EPHEMERAL_SKILL_TAG = "flow-ephemeral";

export interface SweepExpiredDraftSkillsOptions {
	/** Restrict to one org; omit for a fleet-wide sweep. */
	organizationId?: string;
	/** Fallback age threshold for layers without draftTtlDays; 0 expires all eligible drafts in those layers. */
	olderThanDays?: number;
	limit?: number;
	dryRun?: boolean;
	review?: { action: "preview" } | { action: "archive"; ids: string[] };
	now?: Date;
}

export interface SweptDraftSkill {
	id: string;
	organizationId: string;
	tediId: string | null;
	slug: string | null;
	title: string;
	updatedAt: string | null;
}

export interface SweepExpiredDraftSkillsResult {
	archived: number;
	cutoff: string;
	dryRun: boolean;
	entries: SweptDraftSkill[];
	/** What "unused" meant for this sweep, including the read-tracking caveat. */
	note: string;
}

/**
 * Draft TTL: archive either (a) ordinary drafts with zero recorded usage or
 * (b) flow-authored ephemeral drafts whose last use is older than the TTL.
 * A flow run is usage by definition, so applying the ordinary zero-use rule to
 * `flow-ephemeral` skills would retain every successful one forever. Promotion
 * removes a skill from `draft`, which is the explicit keep path. Archived, not
 * deleted — D1 history is the archive.
 */
export async function sweepExpiredDraftSkills(
	db: DbClient,
	options: SweepExpiredDraftSkillsOptions = {},
): Promise<SweepExpiredDraftSkillsResult> {
	const olderThanDays = Math.max(
		options.olderThanDays ?? SKILL_DRAFT_TTL_DAYS,
		0,
	);
	const limit = Math.min(Math.max(options.limit ?? 500, 1), 1000);
	const now = options.now ?? new Date();
	const cutoff = new Date(
		now.getTime() - olderThanDays * 24 * 60 * 60 * 1000,
	).toISOString();

	const skillEntries = coreTable(db, d1SkillEntries);
	const skillUsageEvents = coreTable(db, d1SkillUsageEvents);
	const postgres = coreStore(db) === "postgres";
	// A CASE of bound values alone resolves to text on Postgres.
	const days = (value: number) =>
		postgres ? sql`${value}::numeric` : sql`${value}`;
	const layerTtl = sql`${postgres ? sql`greatest` : sql`max`}(0, coalesce(${skillPolicyKnob(db, sql`${skillEntries.paceLayer}`, "draftTtlDays")},
        case ${skillEntries.paceLayer} when 'innovation' then ${days(DEFAULT_PACE_LAYER_POLICY.innovation.draftTtlDays ?? olderThanDays)}
        when 'differentiation' then ${days(DEFAULT_PACE_LAYER_POLICY.differentiation.draftTtlDays ?? olderThanDays)}
        when 'record' then ${days(DEFAULT_PACE_LAYER_POLICY.record.draftTtlDays ?? olderThanDays)}
        else ${days(olderThanDays)} end))`;
	const layerCutoff = postgres
		? sql`(${now.toISOString()}::timestamptz - (${layerTtl})::float8 * interval '1 day')`
		: sql`datetime(${now.toISOString()}, '-' || ${layerTtl} || ' days')`;
	// Stored times are ISO text or `YYYY-MM-DD HH:MM:SS`; both read as UTC.
	const storedTime = (value: SQL) =>
		postgres
			? sql`CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END`
			: sql`datetime(${value})`;
	const tags = postgres
		? sql`jsonb_array_elements_text(coalesce(${skillEntries.tags}, '[]'::jsonb))`
		: sql`json_each(coalesce(${skillEntries.tags}, '[]'))`;
	const isEphemeralFlow = sql<boolean>`exists (
		select 1
		from ${tags}
		where value = ${FLOW_EPHEMERAL_SKILL_TAG}
	)`;
	const hasNoUsage = and(
		eq(skillEntries.successCount, 0),
		eq(skillEntries.failureCount, 0),
		sql`NOT EXISTS (SELECT 1 FROM ${skillUsageEvents} WHERE ${skillUsageEvents.skillId} = ${skillEntries.id})`,
	);
	const ordinaryDraftIsExpired = and(
		hasNoUsage,
		sql`${storedTime(sql`coalesce(${skillEntries.updatedAt}, ${skillEntries.createdAt})`)} < ${layerCutoff}`,
	);
	const ephemeralFlowIsExpired = and(
		isEphemeralFlow,
		sql`${storedTime(sql`coalesce(${skillEntries.lastUsedAt}, ${skillEntries.updatedAt}, ${skillEntries.createdAt})`)} < ${layerCutoff}`,
	);
	// A draft read within its TTL window is not unused even with zero recorded
	// runs: reads leave a daily date in read_marks (kind 'skill'). The mark is
	// compared against the same per-layer cutoff as the usage predicates.
	const notReadWithinTtl = sql`NOT ${freshReadMarkExists({
		organizationId: skillEntries.organizationId,
		kind: "skill",
		rowId: skillEntries.id,
		sinceDate: postgres
			? sql`to_char(${layerCutoff} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`
			: sql`date(${layerCutoff})`,
	})}`;
	const conditions = [
		eq(skillEntries.lifecycleState, "draft"),
		// Improvement copies have their own deletion sweep and evidence guards.
		sql`NOT EXISTS (SELECT 1 FROM ${tags} WHERE value = 'workflow-improvement')`,
		notReadWithinTtl,
		options.review
			? and(
					ordinaryDraftIsExpired,
					isNull(skillEntries.lastUsedAt),
					sql`NOT EXISTS (SELECT 1 FROM ${d1SkillRuns}
						WHERE ${d1SkillRuns.skillId} = ${skillEntries.id})`,
					sql`NOT ${hasBlockingSkillUser(db, now)}`,
				)
			: or(ordinaryDraftIsExpired, ephemeralFlowIsExpired),
	];
	if (options.organizationId) {
		conditions.push(eq(skillEntries.organizationId, options.organizationId));
	}

	const reviewedIds =
		options.review?.action === "archive" ? options.review.ids : undefined;
	if (reviewedIds && reviewedIds.length > 50) {
		throw new RangeError("At most 50 reviewed skill drafts can be archived");
	}
	const dryRun = options.review
		? options.review.action === "preview"
		: options.dryRun;
	const rows = await db
		.select({
			id: skillEntries.id,
			organizationId: skillEntries.organizationId,
			tediId: skillEntries.tediId,
			slug: skillEntries.slug,
			title: skillEntries.title,
			updatedAt: skillEntries.updatedAt,
		})
		.from(skillEntries)
		.where(
			and(
				...conditions,
				// bound-params: the review guard caps this read at 50 ID binds.
				reviewedIds ? inArray(skillEntries.id, reviewedIds) : undefined,
			),
		)
		.orderBy(
			...(options.review ? [skillEntries.updatedAt, skillEntries.id] : []),
		)
		.limit(limit);

	const reportNote = unusedReportNote(
		`draft TTL per pace layer (global fallback ${olderThanDays} day(s)); skill_usage_events kept 90 day(s)`,
	);
	if (dryRun || rows.length === 0) {
		return {
			archived: rows.length,
			cutoff,
			dryRun: dryRun ?? false,
			entries: rows,
			note: reportNote,
		};
	}

	const note = options.review
		? "Archived from Skills: unused draft past its inactivity window."
		: `Archived by draft-TTL sweep: unused ordinary draft or unpromoted ephemeral flow beyond its resolved pace-layer TTL (global fallback ${olderThanDays} day(s)).`;
	const savedArchiveState = options.review
		? sql`, 'content', ${skillEntries.content}, 'paceLayer', ${skillEntries.paceLayer}`
		: sql``;
	// Leave room under D1's 100-parameter cap for the repeated TTL predicates.
	const archivedIds = new Set<string>();
	for (const ids of chunkForBoundParams(
		rows.map((row) => row.id),
		50,
	)) {
		const applied = await db
			.update(skillEntries)
			.set({
				lifecycleState: "archived",
				paceLayer: paceLayerForLifecycle("archived"),
				archivedFrom: postgres
					? sql`jsonb_build_object('lifecycleState', 'draft', 'revision', ${skillEntries.revision} + 1${savedArchiveState})`
					: sql`json_object('lifecycleState', 'draft', 'revision', ${skillEntries.revision} + 1${savedArchiveState})`,
				revision: sql`${skillEntries.revision} + 1`,
				revisionReasoning: sql`CASE WHEN ${skillEntries.revisionReasoning} IS NULL OR ${skillEntries.revisionReasoning} = '' THEN ${note} ELSE ${skillEntries.revisionReasoning} || ${postgres ? sql`chr(10)` : sql`char(10)`} || ${note} END`,
				updatedAt: now.toISOString(),
			})
			.where(and(inArray(skillEntries.id, ids), ...conditions))
			.returning({ id: skillEntries.id });
		for (const row of applied) archivedIds.add(row.id);
	}

	const entries = rows.filter((row) => archivedIds.has(row.id));
	return {
		archived: entries.length,
		cutoff,
		dryRun: false,
		entries,
		note: reportNote,
	};
}
