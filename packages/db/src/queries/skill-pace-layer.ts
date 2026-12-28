import { type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { SkillEntry, SkillPaceLayer } from "../schema/cognitive";
import { policyPacks } from "../schema-pg/tables/organizations";
import { skillEntries } from "../schema-pg/tables/skills";
import { tedis } from "../schema-pg/tables/tedis";

/**
 * Pace-layer auto-classification (WS6): the strategic layer is derived from
 * lifecycle at write time. draft (and mined proposals, which are drafts) plus
 * stale/archived re-entrants → innovation; active/proven → differentiation;
 * crystallized → record. Manual overrides ride the same force-authority path
 * as lifecycle overrides and are re-derived on the next lifecycle transition.
 */
export function paceLayerForLifecycle(
	state: SkillEntry["lifecycleState"] | null | undefined,
): SkillPaceLayer {
	switch (state ?? "draft") {
		case "crystallized":
			return "record";
		case "active":
		case "proven":
			return "differentiation";
		default:
			return "innovation";
	}
}

export class SkillPaceLayerOverrideError extends Error {
	readonly code = "SKILL_PACE_LAYER_OVERRIDE_BLOCKED";
	constructor(
		message: string,
		readonly details: { skillId: string; to: SkillPaceLayer },
	) {
		super(message);
		this.name = "SkillPaceLayerOverrideError";
	}
}

/** Resolve the owning tedi's pack without crossing organization boundaries. */
export function skillPolicyKnob(
	layer: SkillPaceLayer | SQL,
	knob: "evalRequired" | "draftTtlDays",
) {
	// Read JSON booleans as 1 or 0.
	const value = sql`(select case jsonb_typeof(v) when 'number' then (v #>> '{}')::numeric
            when 'boolean' then case when (v #>> '{}')::boolean then 1 else 0 end end
            from (select ${policyPacks.definition} -> 'paceLayerPolicy' -> (${layer})::text -> ${knob}::text as v) knob)`;
	return sql`(select ${value}
        from ${tedis} join ${policyPacks} on ${policyPacks.id} = ${tedis.policyPackId}
        where ${tedis.id} = ${skillEntries.tediId}
        and ${tedis.organizationId} = ${skillEntries.organizationId}
        and (${policyPacks.organizationId} is null or ${policyPacks.organizationId} = ${skillEntries.organizationId})
        limit 1)`;
}
