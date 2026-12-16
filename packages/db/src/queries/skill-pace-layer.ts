import { type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import {
	type SkillEntry,
	type SkillPaceLayer,
	skillEntries as d1SkillEntries,
} from "../schema/cognitive";
import { policyPacks as d1PolicyPacks } from "../schema/control-plane";
import { tedis as d1Tedis } from "../schema/tedis";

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
	db: DbClient,
	layer: SkillPaceLayer | SQL,
	knob: "evalRequired" | "draftTtlDays",
) {
	const policyPacks = coreTable(db, d1PolicyPacks);
	const tedis = coreTable(db, d1Tedis);
	const skillEntries = coreTable(db, d1SkillEntries);
	// SQLite reads JSON true as 1; read booleans as 1/0 on Postgres too.
	const value =
		coreStore(db) === "postgres"
			? sql`(select case jsonb_typeof(v) when 'number' then (v #>> '{}')::numeric
            when 'boolean' then case when (v #>> '{}')::boolean then 1 else 0 end end
            from (select ${policyPacks.definition} -> 'paceLayerPolicy' -> (${layer})::text -> ${knob}::text as v) knob)`
			: sql`json_extract(${policyPacks.definition}, ${sql`'$.paceLayerPolicy.' || ${layer} || ${"." + knob}`})`;
	return sql`(select ${value}
        from ${tedis} join ${policyPacks} on ${policyPacks.id} = ${tedis.policyPackId}
        where ${tedis.id} = ${skillEntries.tediId}
        and ${tedis.organizationId} = ${skillEntries.organizationId}
        and (${policyPacks.organizationId} is null or ${policyPacks.organizationId} = ${skillEntries.organizationId})
        limit 1)`;
}
