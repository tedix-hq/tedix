import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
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

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
        CREATE TABLE tedis (id TEXT PRIMARY KEY, organization_id TEXT, policy_pack_id TEXT);
        CREATE TABLE policy_packs (id TEXT PRIMARY KEY, organization_id TEXT, definition TEXT);
        INSERT INTO tedis VALUES ('tedi-author', 'org-1', 'policy-1');
        INSERT INTO policy_packs VALUES ('policy-1', 'org-1', '{"paceLayerPolicy":{"differentiation":{"evalRequired":false},"record":{"evalRequired":false}}}');
        CREATE TABLE skill_runs (id TEXT PRIMARY KEY, organization_id TEXT, skill_id TEXT, skill_revision INTEGER, status TEXT, result TEXT);
        CREATE TABLE skill_run_artifacts (id TEXT PRIMARY KEY, run_id TEXT, path TEXT, outcome TEXT, attempt INTEGER NOT NULL DEFAULT 1);
		CREATE TABLE skill_entries (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			tedi_id TEXT,
			domain_id TEXT,
			title TEXT NOT NULL,
			slug TEXT,
			description TEXT,
			content TEXT NOT NULL,
			files TEXT,
			input_schema TEXT,
			success_count INTEGER NOT NULL DEFAULT 0,
			failure_count INTEGER NOT NULL DEFAULT 0,
			last_used_at TEXT,
			avg_duration_ms INTEGER,
			revision INTEGER NOT NULL DEFAULT 1,
			revision_reasoning TEXT,
			supersedes_id TEXT,
			source_skill_id TEXT,
			source_revision INTEGER, improvement_adoption TEXT,
			visibility TEXT NOT NULL DEFAULT 'private',
			agent_skills_format TEXT,
			r2_path TEXT,
			app_id TEXT,
			tool_ids TEXT,
			mcp_app_bindings TEXT,
			summary TEXT,
			tags TEXT,
			audience TEXT,
			preconditions TEXT,
			lifecycle_state TEXT DEFAULT 'draft', archived_from TEXT,
			review_flagged_at TEXT,
			review_flag_reason TEXT,
			pace_layer TEXT NOT NULL DEFAULT 'innovation',
			proposed_by_tedi_id TEXT,
			created_at TEXT DEFAULT CURRENT_TIMESTAMP,
			updated_at TEXT DEFAULT CURRENT_TIMESTAMP
		);
		CREATE TABLE skill_usage_events (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			tedi_id TEXT,
			skill_id TEXT NOT NULL,
			run_id TEXT NOT NULL,
			execution_epoch INTEGER NOT NULL DEFAULT 0,
			source TEXT NOT NULL,
			outcome TEXT NOT NULL,
			error TEXT,
			started_at TEXT,
			finished_at TEXT,
			duration_ms INTEGER,
			created_at TEXT DEFAULT CURRENT_TIMESTAMP
		);
		CREATE TABLE tedi_muscle_memory (
			id TEXT PRIMARY KEY NOT NULL,
			tedi_id TEXT NOT NULL,
			organization_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			name TEXT NOT NULL,
			description TEXT,
			r2_path TEXT,
			usage_count INTEGER NOT NULL DEFAULT 0,
			success_count INTEGER NOT NULL DEFAULT 0,
			failure_count INTEGER NOT NULL DEFAULT 0,
			last_used_at TEXT,
			origin TEXT NOT NULL,
			version INTEGER NOT NULL DEFAULT 1,
			source_skill_id TEXT,
			code_module TEXT,
			allowed_namespaces TEXT,
			created_at TEXT DEFAULT CURRENT_TIMESTAMP,
			updated_at TEXT DEFAULT CURRENT_TIMESTAMP
		);
		CREATE UNIQUE INDEX idx_muscle_memory_tedi_name ON tedi_muscle_memory (tedi_id, name);
	`);

	const insertSkill = (
		row: {
			organizationId?: string;
			tediId?: string | null;
			proposedByTediId?: string | null;
		} = {},
	) => {
		sqlite
			.prepare(
				`INSERT INTO skill_entries (
					id, organization_id, tedi_id, proposed_by_tedi_id, title, slug,
					content, lifecycle_state
				) VALUES ('skill-1', ?, ?, ?, 'Deploy reconciler', 'slug-skill-1', '# Skill', 'proven')`,
			)
			.run(
				row.organizationId ?? "org-1",
				row.tediId === undefined ? "tedi-author" : row.tediId,
				row.proposedByTediId === undefined
					? "tedi-author"
					: row.proposedByTediId,
			);
	};

	let eventSeq = 0;
	const insertEvents = (
		count: number,
		{ orgId = "org-1", outcome = "success" } = {},
	) => {
		for (let i = 0; i < count; i += 1) {
			eventSeq += 1;
			sqlite
				.prepare(
					`INSERT INTO skill_usage_events (
						id, organization_id, tedi_id, skill_id, run_id, execution_epoch,
						source, outcome, created_at
					) VALUES (?, ?, 'tedi-author', 'skill-1', ?, 0, 'workflow_run', ?, ?)`,
				)
				.run(
					`event-${eventSeq}`,
					orgId,
					`run-${eventSeq}`,
					outcome,
					`2026-07-10T00:00:${String(eventSeq).padStart(2, "0")}.000Z`,
				);
		}
	};

	const insertMuscle = (organizationId = "org-1") => {
		sqlite
			.prepare(
				`INSERT INTO tedi_muscle_memory (
					id, tedi_id, organization_id, kind, name, origin, source_skill_id
				) VALUES ('m-1', 'tedi-author', ?, 'action_template', 'muscle-m-1', 'from_skill', 'skill-1')`,
			)
			.run(organizationId);
	};

	const skillRow = () =>
		sqlite
			.prepare(
				`SELECT lifecycle_state as lifecycleState, pace_layer as paceLayer,
					revision_reasoning as revisionReasoning
				 FROM skill_entries WHERE id = 'skill-1'`,
			)
			.get() as {
			lifecycleState: string;
			paceLayer: string | null;
			revisionReasoning: string | null;
		};

	const muscleRows = () =>
		sqlite
			.prepare(
				`SELECT usage_count as usageCount, success_count as successCount,
					failure_count as failureCount
				 FROM tedi_muscle_memory`,
			)
			.all() as Array<{
			usageCount: number;
			successCount: number;
			failureCount: number;
		}>;

	const db = createDbClient(createD1Facade(sqlite));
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
		sqlite,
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
		const f = fixture();
		f.insertSkill({ organizationId: "org-2" });
		f.insertEvents(5, { orgId: "org-2" });
		await rejectsWith(f.crystallize(), "crystallize_out_of_scope");
		expect(f.muscleRows()).toHaveLength(0);
		expect(f.skillRow().lifecycleState).toBe("proven");
	});

	it("rejects below the proven muscle bar — even for an operator", async () => {
		const f = fixture();
		f.insertSkill();
		f.insertEvents(4);
		await rejectsWith(f.crystallize(), "crystallize_requires_proven_evidence");
		expect(f.muscleRows()).toHaveLength(0);
	});

	it("counts only THIS org's ledger evidence toward the bar", async () => {
		const f = fixture();
		f.insertSkill();
		f.insertEvents(5, { orgId: "org-2" });
		await rejectsWith(f.crystallize(), "crystallize_requires_proven_evidence");
	});

	it("rejects while an unrecovered failure sits in the recent window", async () => {
		const f = fixture();
		f.insertSkill();
		f.insertEvents(5);
		f.insertEvents(1, { outcome: "failure" });
		await rejectsWith(f.crystallize(), "crystallize_requires_recovery");
	});

	it("rejects the authoring tedi as crystallization authority", async () => {
		const f = fixture();
		f.insertSkill();
		f.insertEvents(5);
		await rejectsWith(
			f.crystallize({ kind: "tedi", tediId: "tedi-author" }),
			"proposer_cannot_self_approve",
		);
		expect(f.muscleRows()).toHaveLength(0);
	});

	it("rejects a tedi authority on an authorless skill (fails closed)", async () => {
		const f = fixture();
		f.insertSkill({ tediId: null, proposedByTediId: null });
		f.insertEvents(5);
		await rejectsWith(
			f.crystallize({ kind: "tedi", tediId: "tedi-reviewer" }),
			"tedi_force_requires_recorded_author",
		);
	});

	it("a NON-author tedi with proven evidence crystallizes (the ceiling carve-out)", async () => {
		const f = fixture();
		f.insertSkill();
		f.insertEvents(5);
		const entry = await f.crystallize(
			{ kind: "tedi", tediId: "tedi-reviewer" },
			"Premortem: upstream schema drift.",
		);
		expect(entry).toMatchObject({
			sourceSkillId: "skill-1",
			origin: "from_skill",
		});
		expect(f.skillRow()).toEqual({
			lifecycleState: "crystallized",
			paceLayer: "record",
			revisionReasoning: "Premortem: upstream schema drift.",
		});
		expect(f.muscleRows()).toHaveLength(1);
	});
});

describe("recordMuscleUsage / getMuscleMemoryById org scoping (A3)", () => {
	it("a foreign-org id is a no-op: returns undefined, counters untouched", async () => {
		const { db, insertMuscle, muscleRows } = fixture();
		insertMuscle("org-2");
		expect(await recordMuscleUsage(db, "m-1", true, "org-1")).toBeUndefined();
		expect(await getMuscleMemoryById(db, "m-1", "org-1")).toBeUndefined();
		expect(muscleRows()[0]).toEqual({
			usageCount: 0,
			successCount: 0,
			failureCount: 0,
		});
	});

	it("the owning org increments counters and gets the row back", async () => {
		const { db, insertMuscle, muscleRows } = fixture();
		insertMuscle();
		const updated = await recordMuscleUsage(db, "m-1", true, "org-1");
		expect(updated?.sourceSkillId).toBe("skill-1");
		expect((await getMuscleMemoryById(db, "m-1", "org-1"))?.id).toBe("m-1");
		expect(muscleRows()[0]).toEqual({
			usageCount: 1,
			successCount: 1,
			failureCount: 0,
		});
	});
});

describe("record-layer certification gate", () => {
	it("operator is rejected before creating muscle memory, then accepted on a certified revision", async () => {
		const f = fixture();
		f.insertSkill();
		f.insertEvents(5);
		f.sqlite.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"record":{"evalRequired":true}}}'`,
		);
		await rejectsWith(f.crystallize(), "pace_layer_requires_eval");
		expect(f.muscleRows()).toHaveLength(0);
		expect(f.skillRow().lifecycleState).toBe("proven");
		f.sqlite.exec(
			`INSERT INTO skill_runs VALUES ('eval', 'org-1', 'skill-1', 1, 'completed', '{"certification":{"passed":true}}')`,
		);
		await f.crystallize();
		expect(f.muscleRows()).toHaveLength(1);
		expect(f.skillRow().lifecycleState).toBe("crystallized");
	});
});
