import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getMuscleMemoryById,
	recordMuscleUsage,
} from "./cognitive/muscle-memory";
import { crystallizeMuscleFromSkill } from "./cognitive/skill-crystallization";

/**
 * Muscle crystallization is a record-layer promotion of the source skill and
 * is gated at the db layer — org scope, the proven muscle bar from the usage
 * ledger, and disposer separation (via the crystallize carve-out from the tedi force
 * ceiling). recordMuscleUsage is org-scoped in its WHERE.
 */

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
		INSERT INTO policy_packs (id, organization_id, name, slug, published_at, definition)
		VALUES ('policy-1', 'org-1', 'Policy', 'policy', '2026-07-01',
		        '{"paceLayerPolicy":{"differentiation":{"evalRequired":false},"record":{"evalRequired":false}}}');
		INSERT INTO tedis (id, organization_id, name, slug, policy_pack_id)
		VALUES ('tedi-author', 'org-1', 'Author', 'author', 'policy-1'),
		       ('tedi-owner', 'org-1', 'Owner', 'owner', NULL),
		       ('tedi-reviewer', 'org-1', 'Reviewer', 'reviewer', NULL);
	`);
	const insertSkill = async (
		row: {
			organizationId?: string;
			tediId?: string | null;
			proposedByTediId?: string | null;
		} = {},
	) => {
		await engine.query(
			`INSERT INTO skill_entries (
					id, organization_id, tedi_id, proposed_by_tedi_id, title, slug,
					content, lifecycle_state
				) VALUES ('skill-1', $1, $2, $3, 'Deploy reconciler', 'slug-skill-1', '# Skill', 'proven')`,
			[
				row.organizationId ?? "org-1",
				row.tediId === undefined ? "tedi-author" : row.tediId,
				row.proposedByTediId === undefined
					? "tedi-author"
					: row.proposedByTediId,
			],
		);
	};

	let eventSeq = 0;
	const insertEvents = async (
		count: number,
		{ orgId = "org-1", outcome = "success" } = {},
	) => {
		for (let i = 0; i < count; i += 1) {
			eventSeq += 1;
			await engine.query(
				`INSERT INTO skill_usage_events (
						id, organization_id, tedi_id, skill_id, run_id, execution_epoch,
						source, outcome, created_at
					) VALUES ($1, $2, 'tedi-author', 'skill-1', $3, 0, 'workflow_run', $4, $5)`,
				[
					`event-${eventSeq}`,
					orgId,
					`run-${eventSeq}`,
					outcome,
					`2026-07-10T00:00:${String(eventSeq).padStart(2, "0")}.000Z`,
				],
			);
		}
	};

	const insertMuscle = async (organizationId = "org-1") => {
		await engine.query(
			`INSERT INTO tedi_muscle_memory (
					id, tedi_id, organization_id, kind, name, origin, source_skill_id
				) VALUES ('m-1', 'tedi-author', $1, 'action_template', 'muscle-m-1', 'from_skill', 'skill-1')`,
			[organizationId],
		);
	};

	const skillRow = async () => {
		const {
			rows: [skill],
		} = await engine.query<{
			lifecycleState: string;
			paceLayer: string | null;
			revisionReasoning: string | null;
		}>(`SELECT lifecycle_state AS "lifecycleState", pace_layer AS "paceLayer",
		          revision_reasoning AS "revisionReasoning"
		   FROM skill_entries WHERE id = 'skill-1'`);
		return skill!;
	};

	const muscleRows = async () =>
		(
			await engine.query(`SELECT usage_count::int AS "usageCount",
		      success_count::int AS "successCount", failure_count::int AS "failureCount"
		   FROM tedi_muscle_memory`)
		).rows;

	const crystallize = (
		authority: CrystallizeParams["authority"] = { kind: "operator" },
		revisionReasoning?: string,
	) =>
		crystallizeMuscleFromSkill(db, {
			tediId: "tedi-owner",
			organizationId: "org-1",
			skillId: "skill-1",
			kind: "action_template",
			name: "deploy-reconciler",
			authority,
			revisionReasoning,
		});

	return {
		engine,
		db,
		crystallize,
		insertSkill,
		insertEvents,
		insertMuscle,
		skillRow,
		muscleRows,
	};
}

type CrystallizeParams = Parameters<typeof crystallizeMuscleFromSkill>[1];

const rejectsWith = (promise: Promise<unknown>, rule: string) =>
	expect(promise).rejects.toMatchObject({ details: { rule } });

describe("crystallizeMuscleFromSkill (A1 two-layer gate)", () => {
	it("rejects a foreign-org source skill and writes nothing", async () => {
		const f = await fixture();
		await f.insertSkill({ organizationId: "org-2" });
		await f.insertEvents(5, { orgId: "org-2" });
		await rejectsWith(f.crystallize(), "crystallize_out_of_scope");
		expect(await f.muscleRows()).toHaveLength(0);
		expect((await f.skillRow()).lifecycleState).toBe("proven");
	});

	it("rejects below the proven muscle bar — even for an operator", async () => {
		const f = await fixture();
		await f.insertSkill();
		await f.insertEvents(4);
		await rejectsWith(f.crystallize(), "crystallize_requires_proven_evidence");
		expect(await f.muscleRows()).toHaveLength(0);
	});

	it("counts only THIS org's ledger evidence toward the bar", async () => {
		const f = await fixture();
		await f.insertSkill();
		await f.insertEvents(5, { orgId: "org-2" });
		await rejectsWith(f.crystallize(), "crystallize_requires_proven_evidence");
	});

	it("rejects while an unrecovered failure sits in the recent window", async () => {
		const f = await fixture();
		await f.insertSkill();
		await f.insertEvents(5);
		await f.insertEvents(1, { outcome: "failure" });
		await rejectsWith(f.crystallize(), "crystallize_requires_recovery");
	});

	it("rejects the authoring tedi as crystallization authority", async () => {
		const f = await fixture();
		await f.insertSkill();
		await f.insertEvents(5);
		await rejectsWith(
			f.crystallize({ kind: "tedi", tediId: "tedi-author" }),
			"proposer_cannot_self_approve",
		);
		expect(await f.muscleRows()).toHaveLength(0);
	});

	it("rejects a tedi authority on an authorless skill (fails closed)", async () => {
		const f = await fixture();
		await f.insertSkill({ tediId: null, proposedByTediId: null });
		await f.insertEvents(5);
		await rejectsWith(
			f.crystallize({ kind: "tedi", tediId: "tedi-reviewer" }),
			"tedi_force_requires_recorded_author",
		);
	});

	it("a NON-author tedi with proven evidence crystallizes (the ceiling carve-out)", async () => {
		const f = await fixture();
		await f.insertSkill();
		await f.insertEvents(5);
		const entry = await f.crystallize(
			{ kind: "tedi", tediId: "tedi-reviewer" },
			"Premortem: upstream schema drift.",
		);
		expect(entry).toMatchObject({
			sourceSkillId: "skill-1",
			origin: "from_skill",
		});
		expect(await f.skillRow()).toEqual({
			lifecycleState: "crystallized",
			paceLayer: "record",
			revisionReasoning: "Premortem: upstream schema drift.",
		});
		expect(await f.muscleRows()).toHaveLength(1);
	});
});

describe("recordMuscleUsage / getMuscleMemoryById org scoping (A3)", () => {
	it("a foreign-org id is a no-op: returns undefined, counters untouched", async () => {
		const { db, insertSkill, insertMuscle, muscleRows } = await fixture();
		await insertSkill();
		await insertMuscle("org-2");
		expect(await recordMuscleUsage(db, "m-1", true, "org-1")).toBeUndefined();
		expect(await getMuscleMemoryById(db, "m-1", "org-1")).toBeUndefined();
		expect((await muscleRows())[0]).toEqual({
			usageCount: 0,
			successCount: 0,
			failureCount: 0,
		});
	});

	it("the owning org increments counters and gets the row back", async () => {
		const { db, insertSkill, insertMuscle, muscleRows } = await fixture();
		await insertSkill();
		await insertMuscle();
		const updated = await recordMuscleUsage(db, "m-1", true, "org-1");
		expect(updated?.sourceSkillId).toBe("skill-1");
		expect((await getMuscleMemoryById(db, "m-1", "org-1"))?.id).toBe("m-1");
		expect((await muscleRows())[0]).toEqual({
			usageCount: 1,
			successCount: 1,
			failureCount: 0,
		});
	});
});

describe("record-layer certification gate", () => {
	it("operator is rejected before creating muscle memory, then accepted on a certified revision", async () => {
		const f = await fixture();
		await f.insertSkill();
		await f.insertEvents(5);
		await f.engine.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"record":{"evalRequired":true}}}'`,
		);
		await rejectsWith(f.crystallize(), "pace_layer_requires_eval");
		expect(await f.muscleRows()).toHaveLength(0);
		expect((await f.skillRow()).lifecycleState).toBe("proven");
		await f.engine.exec(
			`INSERT INTO skill_runs (id, organization_id, skill_id, skill_revision, status, tedi_id, workflow_instance_id, runtime_environment, result) VALUES ('eval', 'org-1', 'skill-1', 1, 'completed', 'tedi-author', 'eval-workflow', 'production', '{"certification":{"passed":true}}')`,
		);
		await f.crystallize();
		expect(await f.muscleRows()).toHaveLength(1);
		expect((await f.skillRow()).lifecycleState).toBe("crystallized");
	});
});
