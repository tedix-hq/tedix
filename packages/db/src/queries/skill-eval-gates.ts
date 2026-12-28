import { and, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../client";
import type { SkillEntry, SkillPaceLayer } from "../schema/cognitive";
import { DEFAULT_PACE_LAYER_POLICY } from "../schema/control-plane";
import { SkillLifecycleTransitionError } from "./skill-lifecycle-rules";
import {
	LIFECYCLE_RANK,
	type SkillLifecycleState,
} from "./skill-lifecycle-types";
import { skillPolicyKnob } from "./skill-pace-layer";
import { jsonRead } from "../core-store/pg-sql";
import {
	skillEntries,
	skillRunArtifacts,
	skillRuns,
} from "../schema-pg/tables/skills";

export function isSkillLifecyclePromotion(
	current: SkillEntry["lifecycleState"],
	target: SkillLifecycleState,
): boolean {
	return LIFECYCLE_RANK[target] > LIFECYCLE_RANK[current ?? "draft"];
}

/**
 * A skill coming back out of the archive unchanged is a return, not a
 * promotion: it needs no new certification when the archive recorded a state
 * at least as high as the target. A row archived before that record was kept
 * can only be returned by a signed-in person or operator key.
 */
export function isSkillReturnFromArchive(
	current: Pick<SkillEntry, "lifecycleState" | "revision" | "archivedFrom">,
	target: SkillLifecycleState,
	operatorForce: boolean,
): boolean {
	if (current.lifecycleState !== "archived" || target === "archived")
		return false;
	const from = current.archivedFrom;
	if (!from) return operatorForce;
	return (
		from.revision === current.revision &&
		LIFECYCLE_RANK[target] <= LIFECYCLE_RANK[from.lifecycleState]
	);
}

/** Whether a run's own result says its test passed. */
export function certificationPassed() {
	const passed = sql`(${jsonRead(skillRuns.result, ["certification", "passed"], "boolean")} is true
    or ${jsonRead(skillRuns.result, ["certification", "passed"], "number")} = 1)`;
	return sql<boolean>`(
    ${passed}
    or ${jsonRead(skillRuns.result, ["certification", "status"])} = 'passed'
    or ${jsonRead(skillRuns.result, ["certification", "overallStatus"])} = 'passed'
)`;
}

/**
 * A tool call of this run that failed and was never made good. The runtime
 * keeps one record per attempt (`…/attempts/1/calls/run/1.json`), so a call
 * that failed once and passed when the engine retried its step leaves the
 * failure behind for good; it does not count once a later attempt of the same
 * step (`…/attempts/2.json`) succeeded. A failure inside an attempt that
 * itself succeeded still counts: the workflow carried on past a failed call.
 */
function unrecoveredFailedCall() {
	const laterStepAttempt = alias(skillRunArtifacts, "later_step_attempt");
	const failedCallPath = sql`(${skillRunArtifacts.path} ~ 'calls/run/[0-9].*[.]json$'
        or ${skillRunArtifacts.path} ~ 'calls/compensate/[0-9].*[.]json$')`;
	const attemptsAt = sql`strpos(${skillRunArtifacts.path}, '/attempts/')`;
	return sql<boolean>`(
    ${skillRunArtifacts.runId} = ${skillRuns.id}
    and ${skillRunArtifacts.outcome} = 'failure'
    and ${failedCallPath}
    and not exists (
        select 1 from ${skillRunArtifacts} as ${laterStepAttempt}
        where ${laterStepAttempt.runId} = ${skillRunArtifacts.runId}
        and ${laterStepAttempt.outcome} = 'success'
        and ${laterStepAttempt.attempt} > ${skillRunArtifacts.attempt}
        and ${attemptsAt} > 0
        and ${laterStepAttempt.path} = substr(${skillRunArtifacts.path}, 1, ${attemptsAt} + 9)
            || ${laterStepAttempt.attempt} || '.json'
    )
)`;
}

/** Kept in the UPDATE predicate so a concurrent revision cannot reuse an older eval. */
export function skillEvalGateCondition(
	db: DbClient,
	layer: SkillPaceLayer,
	allowRecordedEval = true,
): SQL<boolean> {
	return sql<boolean>`(
        coalesce(${skillPolicyKnob(layer, "evalRequired")}, ${DEFAULT_PACE_LAYER_POLICY[layer].evalRequired ? 1 : 0}) = 0
        or (${allowRecordedEval ? 1 : 0} = 1 and exists (
            select 1 from ${skillRuns}
            where ${skillRuns.skillId} = ${skillEntries.id}
            and ${skillRuns.organizationId} = ${skillEntries.organizationId}
            and ${skillRuns.skillRevision} = ${skillEntries.revision}
            and ${skillRuns.status} = 'completed'
            and ${certificationPassed()}
            and not exists (
                select 1 from ${skillRunArtifacts} where ${unrecoveredFailedCall()}
            )
        ))
    )`;
}

/** Why the eval gate refused, named so the caller can act on it. */
async function describeMissingSkillEval(
	db: DbClient,
	entry: Pick<SkillEntry, "id" | "organizationId">,
	allowRecordedEval: boolean,
): Promise<string> {
	if (!allowRecordedEval)
		return "This change also edits the skill, and a certification run only covers the revision it ran on. Save the edit first, run certification on the new revision, then promote.";
	const runs = await db
		.select({
			runId: skillRuns.id,
			runStatus: skillRuns.status,
			entryRevision: skillEntries.revision,
			passed: sql<number>`case when ${certificationPassed()} then 1 else 0 end`,
			failedCall: sql<
				string | null
			>`(select min(${skillRunArtifacts.path}) from ${skillRunArtifacts} where ${unrecoveredFailedCall()})`,
		})
		.from(skillRuns)
		.innerJoin(
			skillEntries,
			and(
				eq(skillRuns.skillId, skillEntries.id),
				eq(skillRuns.organizationId, skillEntries.organizationId),
				eq(skillRuns.skillRevision, skillEntries.revision),
			),
		)
		.where(
			and(
				eq(skillEntries.id, entry.id),
				eq(skillEntries.organizationId, entry.organizationId),
			),
		)
		.limit(50);
	const completed = runs.filter((run) => run.runStatus === "completed");
	if (completed.length === 0)
		return "No completed run of the current revision was found; run it with certification=true.";
	const passing = completed.find((run) => run.passed === 1);
	if (!passing)
		return `Run ${completed[0]!.runId} completed, but its result does not report certification.passed=true.`;
	return `Run ${passing.runId} reported a pass, but its tool call ${passing.failedCall} failed and its step did not succeed on a later attempt; run certification again.`;
}

export async function assertSkillPaceLayerEval(
	db: DbClient,
	entry: Pick<SkillEntry, "id" | "organizationId" | "lifecycleState">,
	layer: SkillPaceLayer,
	allowRecordedEval = true,
	target?: SkillLifecycleState,
): Promise<void> {
	const [allowed] = await db
		.select({ id: skillEntries.id })
		.from(skillEntries)
		.where(
			and(
				eq(skillEntries.id, entry.id),
				eq(skillEntries.organizationId, entry.organizationId),
				skillEvalGateCondition(db, layer, allowRecordedEval),
			),
		)
		.limit(1);
	if (!allowed)
		throw new SkillLifecycleTransitionError(
			`Promotion into ${layer} requires a recorded passing certification eval for this skill revision. ${await describeMissingSkillEval(db, entry, allowRecordedEval)}`,
			{
				skillId: entry.id,
				from: entry.lifecycleState ?? "draft",
				to: target ?? entry.lifecycleState ?? "draft",
				rule: "pace_layer_requires_eval",
			},
		);
}
