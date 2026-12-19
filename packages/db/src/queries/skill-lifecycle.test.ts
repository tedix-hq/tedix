import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createSkillEntry, updateSkillEntry } from "./cognitive/skill-crud";
import { sweepExpiredDraftSkills } from "./skill-draft-sweep";
import {
	clampLifecycleToTediForceCeiling,
	nextSkillLifecycleState,
} from "./skill-lifecycle";
import { SkillPaceLayerOverrideError } from "./skill-pace-layer";

const operatorForce = {
	force: true,
	forceAuthority: { kind: "operator" },
} as const;
const reviewerForce = {
	force: true,
	forceAuthority: { kind: "tedi", tediId: "tedi-reviewer" },
} as const;

function fixture(options?: { onPrepare?: (query: string) => void }) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
        CREATE TABLE tedis (id TEXT PRIMARY KEY, organization_id TEXT, policy_pack_id TEXT);
        CREATE TABLE policy_packs (id TEXT PRIMARY KEY, organization_id TEXT, definition TEXT);
        INSERT INTO tedis VALUES ('tedi-1', 'org-1', 'policy-1');
        INSERT INTO policy_packs VALUES ('policy-1', 'org-1', '{"paceLayerPolicy":{"differentiation":{"evalRequired":false},"record":{"evalRequired":false}}}');
        CREATE TABLE skill_schedules (id TEXT PRIMARY KEY, skill_id TEXT, organization_id TEXT, enabled INTEGER, updated_at TEXT);
        CREATE TABLE dispatcher_health_reports (org_id TEXT, rules_skill_id TEXT, reported_at TEXT);
        CREATE TABLE projects (org_id TEXT, status TEXT, metadata TEXT);
        CREATE TABLE skill_runs (id TEXT PRIMARY KEY, organization_id TEXT, skill_id TEXT, skill_revision INTEGER, status TEXT, result TEXT);
        CREATE TABLE skill_run_artifacts (id TEXT PRIMARY KEY, run_id TEXT, path TEXT, outcome TEXT, attempt INTEGER NOT NULL DEFAULT 1);
		CREATE TABLE skill_entries (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			tedi_id TEXT,
			domain_id TEXT,
			title TEXT NOT NULL,
			slug TEXT,
			folder_path TEXT,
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
			lifecycle_state TEXT DEFAULT 'draft',
			archived_from TEXT,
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
		CREATE UNIQUE INDEX uniq_skill_usage_events_run
			ON skill_usage_events (run_id, execution_epoch);
		CREATE TABLE read_marks (
			organization_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			row_id TEXT NOT NULL,
			last_read_on TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (organization_id, kind, row_id)
		);
	`);

	const insertSkill = (row: {
		id: string;
		lifecycleState?: string;
		successCount?: number;
		organizationId?: string;
		updatedAt?: string | null;
		createdAt?: string;
		lastUsedAt?: string | null;
		tags?: string[] | null;
		proposedByTediId?: string | null;
		/** null = org-scoped (authorless unless proposedByTediId is set). */
		tediId?: string | null;
		files?: Record<string, string> | null;
	}) => {
		sqlite
			.prepare(
				`INSERT INTO skill_entries (
					id, organization_id, tedi_id, title, slug, content,
					success_count, lifecycle_state, created_at, updated_at,
					last_used_at, tags, proposed_by_tedi_id, files
				) VALUES (?, ?, ?, 'Deploy reconciler', ?, '# Skill', ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.id,
				row.organizationId ?? "org-1",
				row.tediId === undefined ? "tedi-1" : row.tediId,
				`slug-${row.id}`,
				row.successCount ?? 0,
				row.lifecycleState ?? "active",
				row.createdAt ?? "2026-07-01T00:00:00.000Z",
				row.updatedAt === undefined
					? "2026-07-01T00:00:00.000Z"
					: row.updatedAt,
				row.lastUsedAt ?? null,
				row.tags ? JSON.stringify(row.tags) : null,
				row.proposedByTediId ?? null,
				JSON.stringify(
					row.files === undefined
						? { "scripts/workflow.ts": "export default {}" }
						: row.files,
				),
			);
	};

	let eventSeq = 0;
	const insertEvent = (row: {
		skillId: string;
		outcome: "success" | "failure";
		source?: "workflow_run" | "muscle_memory" | "direct";
		organizationId?: string;
		createdAt?: string;
	}) => {
		eventSeq += 1;
		sqlite
			.prepare(
				`INSERT INTO skill_usage_events (
					id, organization_id, tedi_id, skill_id, run_id, execution_epoch,
					source, outcome, created_at
				) VALUES (?, ?, 'tedi-1', ?, ?, 0, ?, ?, ?)`,
			)
			.run(
				`event-${eventSeq}`,
				row.organizationId ?? "org-1",
				row.skillId,
				`run-${eventSeq}`,
				row.source ?? "workflow_run",
				row.outcome,
				row.createdAt ??
					`2026-07-10T00:00:${String(eventSeq).padStart(2, "0")}.000Z`,
			);
	};

	const skillRow = (id: string) =>
		sqlite
			.prepare(
				`SELECT content, lifecycle_state as lifecycleState, revision,
					pace_layer as paceLayer
				 FROM skill_entries WHERE id = ?`,
			)
			.get(id) as {
			content: string;
			lifecycleState: string;
			revision: number;
			paceLayer: string | null;
		};

	const insertCertification = (skillId: string, revision = 1) =>
		sqlite
			.prepare(
				`INSERT INTO skill_runs VALUES ('eval', 'org-1', ?, ?, 'completed', '{"certification":{"passed":true}}')`,
			)
			.run(skillId, revision);

	return {
		sqlite,
		db: createDbClient(createD1Facade(sqlite, options)),
		insertSkill,
		insertEvent,
		insertCertification,
		skillRow,
	};
}

describe("nextSkillLifecycleState", () => {
	it("keeps a draft with verified evidence from advancing on direct success", () => {
		expect(
			nextSkillLifecycleState({
				current: "draft",
				success: true,
				promotionEligible: false,
				verifiedSuccessCount: 1,
				recentOutcomes: ["success"],
			}),
		).toEqual({ state: "draft", flagForReview: false });
	});

	it("does not activate a draft on failure even with prior verified evidence", () => {
		expect(
			nextSkillLifecycleState({
				current: "draft",
				success: false,
				promotionEligible: true,
				verifiedSuccessCount: 1,
				recentOutcomes: ["failure", "success"],
			}),
		).toEqual({ state: "draft", flagForReview: false });
	});

	it("blocks automatic promotion with only four verified successes", () => {
		expect(
			nextSkillLifecycleState({
				current: "active",
				success: true,
				promotionEligible: true,
				verifiedSuccessCount: 4,
				recentOutcomes: Array(4).fill("success"),
			}),
		).toEqual({ state: "active", flagForReview: false });
	});

	it("withholds automatic promotion until two successes follow the latest failure", () => {
		const outcomes = [
			"success",
			"failure",
			"success",
			"success",
			"success",
			"success",
		] as const;
		const advance = (recentOutcomes: Array<"success" | "failure">) =>
			nextSkillLifecycleState({
				current: "active",
				success: true,
				promotionEligible: true,
				verifiedSuccessCount: 7,
				recentOutcomes,
			}).state;
		expect(advance([...outcomes])).toBe("active");
		expect(advance(["success", ...outcomes])).toBe("proven");
	});

	it("does not demote below 3 consecutive failures", () => {
		expect(
			nextSkillLifecycleState({
				current: "proven",
				success: false,
				promotionEligible: true,
				verifiedSuccessCount: 7,
				recentOutcomes: ["failure", "failure", "success"],
			}),
		).toEqual({ state: "proven", flagForReview: false });
	});

	it("archived skills never transition", () => {
		expect(
			nextSkillLifecycleState({
				current: "archived",
				success: true,
				promotionEligible: true,
				verifiedSuccessCount: 10,
				recentOutcomes: ["success"],
			}),
		).toEqual({ state: "archived", flagForReview: false });
	});
});

describe("skill creation and lifecycle updates", () => {
	it("requires new skills to start as drafts in the innovation layer", async () => {
		const { db, skillRow } = fixture();
		const input = {
			id: "new-skill",
			organizationId: "org-1",
			tediId: "tedi-1",
			title: "New skill",
			content: "# Skill",
		};
		await expect(
			createSkillEntry(db, { ...input, lifecycleState: "active" }),
		).rejects.toMatchObject({ details: { rule: "new_skills_start_draft" } });
		await createSkillEntry(db, input);
		expect(skillRow(input.id)).toMatchObject({
			lifecycleState: "draft",
			paceLayer: "innovation",
		});
	});

	it("activates an executable draft only after a verified success", async () => {
		const { db, insertSkill, insertEvent, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "draft" });
		const activate = () =>
			updateSkillEntry(db, "skill-1", { lifecycleState: "active" });
		const requiresEvidence = { details: { rule: "active_requires_success" } };
		await expect(activate()).rejects.toMatchObject(requiresEvidence);
		insertEvent({ skillId: "skill-1", outcome: "failure" });
		await expect(activate()).rejects.toMatchObject(requiresEvidence);
		insertEvent({ skillId: "skill-1", outcome: "success", source: "direct" });
		await expect(activate()).rejects.toMatchObject(requiresEvidence);
		expect(skillRow("skill-1").lifecycleState).toBe("draft");

		insertEvent({ skillId: "skill-1", outcome: "success" });
		await activate();
		expect(skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			paceLayer: "differentiation",
		});
	});

	it("requires five verified successes and two consecutive successes after failures", async () => {
		const { db, insertSkill, insertEvent, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "active" });
		const promote = () =>
			updateSkillEntry(db, "skill-1", { lifecycleState: "proven" });
		const success = () =>
			insertEvent({ skillId: "skill-1", outcome: "success" });
		for (let i = 0; i < 4; i++) success();
		await expect(promote()).rejects.toMatchObject({
			details: { rule: "proven_requires_successes" },
		});

		success();
		insertEvent({ skillId: "skill-1", outcome: "failure" });
		for (let i = 0; i < 10; i++) {
			insertEvent({ skillId: "skill-1", outcome: "success", source: "direct" });
		}
		const requiresRecovery = { details: { rule: "proven_requires_recovery" } };
		await expect(promote()).rejects.toMatchObject(requiresRecovery);
		success();
		await expect(promote()).rejects.toMatchObject(requiresRecovery);
		expect(skillRow("skill-1").lifecycleState).toBe("active");

		success();
		await promote();
		expect(skillRow("skill-1").lifecycleState).toBe("proven");
	});

	it("activates instruction-only skills without evidence but still gates proven", async () => {
		const { db, insertSkill, skillRow } = fixture();
		insertSkill({
			id: "skill-1",
			lifecycleState: "draft",
			files: { "references/guide.md": "# Guide" },
		});
		await updateSkillEntry(db, "skill-1", { lifecycleState: "active" });
		expect(skillRow("skill-1").lifecycleState).toBe("active");
		await expect(
			updateSkillEntry(db, "skill-1", { lifecycleState: "proven" }),
		).rejects.toMatchObject({ details: { rule: "proven_requires_successes" } });
	});

	it.each(["add", "remove"])(
		"cannot %s a workflow to bypass activation evidence",
		async (edit) => {
			const { db, insertSkill, skillRow } = fixture();
			const workflow = { "scripts/workflow.ts": "export default {}" };
			insertSkill({
				id: "skill-1",
				lifecycleState: "draft",
				files: edit === "add" ? null : workflow,
			});
			await expect(
				updateSkillEntry(db, "skill-1", {
					lifecycleState: "active",
					files: edit === "add" ? workflow : null,
				}),
			).rejects.toMatchObject({ details: { rule: "active_requires_success" } });
			expect(skillRow("skill-1").lifecycleState).toBe("draft");
		},
	);

	it("force promotion without a named authority fails closed", async () => {
		const { db, insertSkill } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "draft" });
		await expect(
			updateSkillEntry(
				db,
				"skill-1",
				{ lifecycleState: "active" },
				{ force: true },
			),
		).rejects.toMatchObject({ details: { rule: "force_requires_authority" } });
	});

	it("allows a different tedi to force promotion but rejects the recorded proposer", async () => {
		const { db, insertSkill, skillRow } = fixture();
		insertSkill({
			id: "skill-1",
			lifecycleState: "draft",
			proposedByTediId: "tedi-author",
		});
		await expect(
			updateSkillEntry(
				db,
				"skill-1",
				{ lifecycleState: "active" },
				{
					force: true,
					forceAuthority: { kind: "tedi", tediId: "tedi-author" },
				},
			),
		).rejects.toMatchObject({
			details: { rule: "proposer_cannot_self_approve" },
		});
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "active" },
			reviewerForce,
		);
		expect(skillRow("skill-1").lifecycleState).toBe("active");
	});

	it("force promotion by the scoped tedi is rejected when authorship is unrecorded (pre-authorship fallback)", async () => {
		const { db, insertSkill } = fixture();
		// insertSkill scopes every row to 'tedi-1'; proposed_by_tedi_id stays null.
		insertSkill({ id: "skill-1", lifecycleState: "draft" });
		await expect(
			updateSkillEntry(
				db,
				"skill-1",
				{ lifecycleState: "active" },
				{ force: true, forceAuthority: { kind: "tedi", tediId: "tedi-1" } },
			),
		).rejects.toMatchObject({
			details: { rule: "proposer_cannot_self_approve" },
		});
	});

	it("archives the manifest and timer together and keeps restore paused", async () => {
		const { db, sqlite, insertSkill, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "active" });
		const content =
			'---\nname: nightly\ncapabilities:\n  schedule:\n    cron: "0 8 * * *"\n---\n# Keep this body\n';
		sqlite
			.prepare("UPDATE skill_entries SET content = ? WHERE id = 'skill-1'")
			.run(content);
		sqlite.exec(
			"INSERT INTO skill_schedules VALUES ('timer', 'skill-1', 'org-1', 1, null)",
		);
		await updateSkillEntry(db, "skill-1", {
			lifecycleState: "archived",
			revision: 2,
		});
		expect(skillRow("skill-1")).toMatchObject({
			lifecycleState: "archived",
			revision: 2,
		});
		expect(skillRow("skill-1").content).toContain("enabled: false");
		expect(skillRow("skill-1").content).toContain("---\n# Keep this body\n");
		expect(sqlite.prepare("SELECT enabled FROM skill_schedules").get()).toEqual(
			{ enabled: 0 },
		);
		await updateSkillEntry(db, "skill-1", { lifecycleState: "draft" });
		expect(skillRow("skill-1").content).toContain("enabled: false");
		expect(sqlite.prepare("SELECT enabled FROM skill_schedules").get()).toEqual(
			{ enabled: 0 },
		);
	});

	it("rolls back the archive revision when pausing its timer fails", async () => {
		const { db, sqlite, insertSkill, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "active" });
		sqlite.exec(`
			INSERT INTO skill_schedules VALUES ('timer', 'skill-1', 'org-1', 1, null);
			CREATE TRIGGER refuse_pause BEFORE UPDATE ON skill_schedules BEGIN SELECT RAISE(ABORT, 'pause failed'); END;
		`);
		await expect(
			updateSkillEntry(db, "skill-1", {
				lifecycleState: "archived",
				revision: 2,
			}),
		).rejects.toThrow();
		expect(skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			revision: 1,
		});
	});

	it("reports a concurrent revision change when archiving an active skill", async () => {
		const setup = fixture({
			onPrepare: (query) => {
				if (query.startsWith('update "skill_entries"'))
					setup.sqlite.exec(
						"UPDATE skill_entries SET revision = 2 WHERE id = 'skill-1'",
					);
			},
		});
		setup.insertSkill({ id: "skill-1", lifecycleState: "active" });
		await expect(
			updateSkillEntry(setup.db, "skill-1", { lifecycleState: "archived" }),
		).rejects.toMatchObject({
			message: expect.stringMatching(/concurrent/i),
			details: { from: "active", to: "archived", rule: "concurrent_change" },
		});
		expect(setup.skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			revision: 2,
		});
	});

	it("does not archive or pause a skill outside the requested organization", async () => {
		const { db, sqlite, insertSkill, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "active" });
		sqlite.exec(
			"INSERT INTO skill_schedules VALUES ('timer', 'skill-1', 'org-1', 1, null)",
		);
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "archived" },
			{ organizationId: "other-org" },
		);
		expect(skillRow("skill-1").lifecycleState).toBe("active");
		expect(sqlite.prepare("SELECT enabled FROM skill_schedules").get()).toEqual(
			{ enabled: 1 },
		);
	});

	it.each([
		["active", "proven"],
		["proven", "crystallized"],
	] as const)("rejects tedi force from %s to %s", async (from, to) => {
		const { db, insertSkill } = fixture();
		insertSkill({
			id: "skill-1",
			lifecycleState: from,
			proposedByTediId: "tedi-author",
		});
		await expect(
			updateSkillEntry(db, "skill-1", { lifecycleState: to }, reviewerForce),
		).rejects.toMatchObject({ details: { rule: "tedi_force_ceiling" } });
	});

	it("allows demotion and permits forced archival without promotion authority", async () => {
		const { db, insertSkill, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "proven" });
		await updateSkillEntry(db, "skill-1", { lifecycleState: "active" });
		expect(skillRow("skill-1").lifecycleState).toBe("active");
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "archived" },
			{ force: true },
		);
		expect(skillRow("skill-1").lifecycleState).toBe("archived");
	});

	it("operator force to crystallized is unaffected by the tedi ceiling", async () => {
		const { db, insertSkill, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "proven" });
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "crystallized" },
			operatorForce,
		);
		expect(skillRow("skill-1").lifecycleState).toBe("crystallized");
		expect(skillRow("skill-1").paceLayer).toBe("record");
	});

	it("tedi force on an AUTHORLESS entry fails closed (no proposer≠approver proof)", async () => {
		const { db, insertSkill } = fixture();
		// Both authoring identities null: org-scoped row, no recorded proposer.
		insertSkill({
			id: "skill-1",
			lifecycleState: "draft",
			tediId: null,
			proposedByTediId: null,
		});
		await expect(
			updateSkillEntry(
				db,
				"skill-1",
				{ lifecycleState: "active" },
				reviewerForce,
			),
		).rejects.toMatchObject({
			details: { rule: "tedi_force_requires_recorded_author" },
		});
	});

	it("blocks direct transitions to crystallized — muscle crystallization owns that write", async () => {
		const { db, insertSkill } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "proven" });
		await expect(
			updateSkillEntry(db, "skill-1", { lifecycleState: "crystallized" }),
		).rejects.toMatchObject({ details: { rule: "crystallize_via_muscle" } });
	});

	it.each(["stale", "archived"] as const)(
		"gates executable revival from %s on verified success",
		async (lifecycleState) => {
			const { db, insertSkill } = fixture();
			insertSkill({ id: "skill-1", lifecycleState });
			await expect(
				updateSkillEntry(db, "skill-1", { lifecycleState: "active" }),
			).rejects.toMatchObject({ details: { rule: "active_requires_success" } });
		},
	);
});

it("clamps tedi workshop promotions without demoting or blocking archival", () => {
	expect(clampLifecycleToTediForceCeiling(null, "crystallized")).toBe("active");
	expect(clampLifecycleToTediForceCeiling("proven", "crystallized")).toBe(
		"proven",
	);
	expect(clampLifecycleToTediForceCeiling("draft", "archived")).toBe(
		"archived",
	);
});

describe("pace-layer auto-classification (WS6)", () => {
	it("blocks a manual paceLayer override without the force-authority path", async () => {
		const { db, insertSkill, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "active" });
		await expect(
			updateSkillEntry(db, "skill-1", { paceLayer: "record" }),
		).rejects.toBeInstanceOf(SkillPaceLayerOverrideError);
		expect(skillRow("skill-1").paceLayer).toBe("innovation");
		await updateSkillEntry(
			db,
			"skill-1",
			{ paceLayer: "record" },
			{ force: true },
		);
		expect(skillRow("skill-1").paceLayer).toBe("record");
	});

	it("an explicit forced override wins over auto-derivation in the same write", async () => {
		const { db, insertSkill, skillRow } = fixture();
		insertSkill({ id: "skill-1", lifecycleState: "draft" });
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "active", paceLayer: "record" },
			operatorForce,
		);
		expect(skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			paceLayer: "record",
		});
	});
});

describe("sweepExpiredDraftSkills", () => {
	it("previews and archives only unused expired drafts in the selected organization", async () => {
		const { db, insertSkill, insertEvent, skillRow } = fixture();
		insertSkill({ id: "expired", lifecycleState: "draft" });
		insertSkill({
			id: "fresh",
			lifecycleState: "draft",
			updatedAt: "2026-07-10T00:00:00.000Z",
		});
		insertSkill({ id: "used", lifecycleState: "draft" });
		insertEvent({ skillId: "used", outcome: "failure" });
		insertSkill({ id: "counted", lifecycleState: "draft", successCount: 2 });
		insertSkill({
			id: "improvement",
			lifecycleState: "draft",
			tags: ["workflow-improvement"],
		});
		insertSkill({
			id: "active",
			lifecycleState: "active",
			tags: ["flow-ephemeral"],
		});
		insertSkill({
			id: "foreign",
			lifecycleState: "draft",
			organizationId: "org-2",
		});

		const options = {
			organizationId: "org-1",
			olderThanDays: 0,
			now: new Date("2026-07-16T00:00:00.000Z"),
		};
		const preview = await sweepExpiredDraftSkills(db, {
			...options,
			dryRun: true,
		});
		expect(preview.entries.map((entry) => entry.id)).toEqual(["expired"]);
		expect(skillRow("expired").lifecycleState).toBe("draft");

		const result = await sweepExpiredDraftSkills(db, options);
		expect(result.entries.map((entry) => entry.id)).toEqual(["expired"]);
		expect(skillRow("expired")).toMatchObject({
			lifecycleState: "archived",
			paceLayer: "innovation",
			revision: 2,
		});
		for (const id of ["fresh", "used", "counted", "foreign", "improvement"]) {
			expect(skillRow(id).lifecycleState).toBe("draft");
		}
		expect(skillRow("active").lifecycleState).toBe("active");
	});

	it("reviews only unused drafts and rechecks that the reviewed IDs are still safe to archive", async () => {
		const { db, sqlite, insertSkill, insertEvent, skillRow } = fixture();
		for (const id of [
			"archive-me",
			"started-after-preview",
			"not-reviewed",
			"already-used",
			"scheduled",
		]) {
			insertSkill({
				id,
				lifecycleState: "draft",
				tags: ["flow-ephemeral"],
				updatedAt: "2026-06-01T00:00:00.000Z",
			});
		}
		insertEvent({ skillId: "already-used", outcome: "success" });
		sqlite.exec(`INSERT INTO skill_schedules (id, skill_id, organization_id, enabled)
			VALUES ('timer', 'scheduled', 'org-1', 1)`);
		const options = {
			organizationId: "org-1",
			now: new Date("2026-07-16T00:00:00.000Z"),
		};
		const preview = await sweepExpiredDraftSkills(db, {
			...options,
			review: { action: "preview" },
		});
		expect(preview.entries.map((row) => row.id)).toEqual([
			"archive-me",
			"not-reviewed",
			"started-after-preview",
		]);
		expect(skillRow("archive-me").lifecycleState).toBe("draft");
		sqlite.exec(`INSERT INTO skill_runs (id, organization_id, skill_id, status)
			VALUES ('new-run', 'org-1', 'started-after-preview', 'queued')`);
		const archived = await sweepExpiredDraftSkills(db, {
			...options,
			review: {
				action: "archive",
				ids: ["archive-me", "started-after-preview"],
			},
		});
		expect(archived.entries.map((row) => row.id)).toEqual(["archive-me"]);
		const entries = sqlite
			.prepare(
				"SELECT id, archived_from FROM skill_entries WHERE lifecycle_state = 'archived'",
			)
			.all();
		expect(entries.map((entry) => entry.id)).toEqual(["archive-me"]);
		expect(JSON.parse(entries[0]!.archived_from as string)).toEqual({
			lifecycleState: "draft",
			revision: 2,
			content: "# Skill",
			paceLayer: "innovation",
		});
	});

	it("keeps a full reviewed archive batch within D1's bind limit", async () => {
		const { db, insertSkill } = fixture();
		const ids = Array.from({ length: 50 }, (_, index) => `draft-${index}`);
		for (const id of ids) insertSkill({ id, lifecycleState: "draft" });
		const options = {
			organizationId: "org-1",
			now: new Date("2026-07-16T00:00:00.000Z"),
		};
		await expect(
			sweepExpiredDraftSkills(db, {
				...options,
				review: { action: "archive", ids: [...ids, "overflow"] },
			}),
		).rejects.toThrow(RangeError);
		const result = await sweepExpiredDraftSkills(db, {
			...options,
			review: { action: "archive", ids },
		});
		expect(result.archived).toBe(50);
	});
});

describe("pace-layer eval and TTL policy", () => {
	it("honors the layer's certification policy for operator force", async () => {
		const { db, sqlite, insertSkill, insertCertification, skillRow } =
			fixture();
		const promote = (id: string) =>
			updateSkillEntry(db, id, { lifecycleState: "active" }, operatorForce);
		insertSkill({ id: "eval-optional", lifecycleState: "draft" });
		await promote("eval-optional");
		expect(skillRow("eval-optional").lifecycleState).toBe("active");

		insertSkill({ id: "candidate", lifecycleState: "draft", tediId: null });
		insertCertification("candidate", 2);
		await expect(promote("candidate")).rejects.toMatchObject({
			details: { rule: "pace_layer_requires_eval" },
		});
		sqlite.exec("UPDATE skill_runs SET skill_revision = 1");
		await promote("candidate");
		expect(skillRow("candidate").lifecycleState).toBe("active");
	});

	it("requires certification for manual layer moves and baseline promotion within a layer", async () => {
		const { db, sqlite, insertSkill } = fixture();
		insertSkill({ id: "candidate", lifecycleState: "active" });
		sqlite.exec("UPDATE skill_entries SET pace_layer = 'differentiation'");
		sqlite.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"differentiation":{"evalRequired":true},"record":{"evalRequired":true}}}'`,
		);
		await expect(
			updateSkillEntry(db, "candidate", { paceLayer: "record" }, operatorForce),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		await expect(
			updateSkillEntry(db, "candidate", { tediId: null, revision: 2 }),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		sqlite.exec(
			`INSERT INTO skill_runs VALUES ('eval', 'org-1', 'candidate', 1, 'completed', '{"certification":{"status":"passed"}}')`,
		);
		await updateSkillEntry(
			db,
			"candidate",
			{ paceLayer: "record" },
			operatorForce,
		);
		await updateSkillEntry(db, "candidate", { tediId: null, revision: 2 });
	});

	it("returns an unchanged archived skill to its earlier state without a new certification", async () => {
		const { db, sqlite, insertSkill, skillRow } = fixture();
		insertSkill({ id: "rules", lifecycleState: "active", files: null });
		insertSkill({ id: "old-draft", lifecycleState: "draft", files: null });
		sqlite.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"differentiation":{"evalRequired":true}}}'`,
		);
		for (const id of ["rules", "old-draft"])
			await updateSkillEntry(db, id, { lifecycleState: "archived" });
		// A draft does not come back as active through the archive.
		await expect(
			updateSkillEntry(db, "old-draft", { lifecycleState: "active" }),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		// Nor does an edit ride along with the return.
		await expect(
			updateSkillEntry(db, "rules", {
				lifecycleState: "active",
				content: "different rules",
			}),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		await updateSkillEntry(db, "rules", { lifecycleState: "active" });
		expect(skillRow("rules").lifecycleState).toBe("active");
	});

	it.each(["failed", "foreign", "failed-artifact"])(
		"rejects %s certification evidence",
		async (kind) => {
			const { db, sqlite, insertSkill } = fixture();
			insertSkill({ id: "candidate", lifecycleState: "draft", tediId: null });
			sqlite
				.prepare(
					"INSERT INTO skill_runs VALUES ('eval', ?, 'candidate', 1, ?, ?)",
				)
				.run(
					kind === "foreign" ? "org-other" : "org-1",
					kind === "failed" ? "failed" : "completed",
					'{"certification":{"status":"passed"}}',
				);
			if (kind === "failed-artifact")
				sqlite.exec(
					"INSERT INTO skill_run_artifacts (id, run_id, path, outcome) VALUES ('artifact', 'eval', 'calls/run/0.json', 'failure')",
				);
			await expect(
				updateSkillEntry(
					db,
					"candidate",
					{ lifecycleState: "active" },
					operatorForce,
				),
			).rejects.toMatchObject({
				details: { rule: "pace_layer_requires_eval" },
			});
		},
	);

	// Paths and outcomes as the skill runtime writes them: one row per step
	// attempt and per tool call, each mirrored under `timeline/`.
	function certificationRun(
		sqlite: DatabaseSync,
		artifacts: [path: string, outcome: string, attempt: number][],
	) {
		sqlite.exec(
			`INSERT INTO skill_runs VALUES ('eval', 'org-1', 'candidate', 1, 'completed', '{"mode":"check","certification":{"passed":true,"checks":7,"passedChecks":7},"writes":0}')`,
		);
		const insert = sqlite.prepare(
			"INSERT INTO skill_run_artifacts (id, run_id, path, outcome, attempt) VALUES (?, 'eval', ?, ?, ?)",
		);
		for (const [path, outcome, attempt] of artifacts) {
			insert.run(`a:${path}`, path, outcome, attempt);
			insert.run(`t:${path}`, `timeline/${path}`, outcome, attempt);
		}
	}
	const activate = (db: ReturnType<typeof fixture>["db"]) =>
		updateSkillEntry(db, "candidate", {
			lifecycleState: "active",
			revision: 2,
		});

	it("activates a draft whose certification run retried a failed tool call and then passed", async () => {
		const { db, sqlite, insertSkill, insertEvent, skillRow } = fixture();
		insertSkill({ id: "candidate", lifecycleState: "draft", tediId: null });
		insertEvent({ skillId: "candidate", outcome: "success" });
		const step = "epochs/1/steps/read-inbox/1/attempts";
		certificationRun(sqlite, [
			[`${step}/1.json`, "failure", 1],
			[`${step}/1/calls/run/1.json`, "failure", 1],
			[`${step}/2.json`, "success", 2],
			[`${step}/2/calls/run/1.json`, "success", 2],
		]);
		await activate(db);
		expect(skillRow("candidate").lifecycleState).toBe("active");
	});

	it.each([
		["the step never recovered", "failure"],
		["the workflow carried on past it", "success"],
	])("still refuses a failed tool call when %s", async (_case, stepOutcome) => {
		const { db, sqlite, insertSkill, insertEvent } = fixture();
		insertSkill({ id: "candidate", lifecycleState: "draft", tediId: null });
		insertEvent({ skillId: "candidate", outcome: "success" });
		const step = "epochs/1/steps/read-inbox/1/attempts";
		certificationRun(sqlite, [
			[`${step}/1.json`, stepOutcome, 1],
			[`${step}/1/calls/run/1.json`, "failure", 1],
			// A different step succeeding on a later attempt recovers nothing here.
			["epochs/1/steps/other/2/attempts/2.json", "success", 2],
		]);
		await expect(activate(db)).rejects.toMatchObject({
			message: expect.stringContaining(`${step}/1/calls/run/1.json`),
			details: {
				rule: "pace_layer_requires_eval",
				from: "draft",
				to: "active",
			},
		});
	});

	it("uses per-layer TTL before the global fallback for ordinary and ephemeral drafts", async () => {
		const { db, sqlite, insertSkill, skillRow } = fixture();
		sqlite.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"innovation":{"draftTtlDays":3},"record":{"draftTtlDays":30}}}'`,
		);
		for (const id of ["short", "long", "fallback"])
			insertSkill({
				id,
				lifecycleState: "draft",
				updatedAt: "2026-07-15T00:00:00.000Z",
			});
		insertSkill({ id: "fallback-old", lifecycleState: "draft" });
		for (const [id, lastUsedAt] of [
			["ephemeral", "2026-07-15T00:00:00.000Z"],
			["recently-used", "2026-07-19T00:00:00.000Z"],
		] as const) {
			insertSkill({
				id,
				lifecycleState: "draft",
				tags: ["flow-ephemeral"],
				successCount: 1,
				lastUsedAt,
			});
		}
		sqlite.exec(
			"UPDATE skill_entries SET pace_layer = 'record' WHERE id = 'long'; UPDATE skill_entries SET pace_layer = 'differentiation' WHERE id IN ('fallback', 'fallback-old')",
		);
		const result = await sweepExpiredDraftSkills(db, {
			now: new Date("2026-07-20T00:00:00.000Z"),
			olderThanDays: 10,
		});
		expect(result.entries.map((entry) => entry.id).sort()).toEqual([
			"ephemeral",
			"fallback-old",
			"short",
		]);
		for (const id of ["long", "fallback", "recently-used"]) {
			expect(skillRow(id).lifecycleState).toBe("draft");
		}
	});
});

describe("eval promotion write predicate", () => {
	it("rechecks certification at the final update", async () => {
		const setup = fixture({
			onPrepare: (query) => {
				if (query.startsWith('update "skill_entries"'))
					setup.sqlite.exec("UPDATE skill_runs SET status = 'failed'");
			},
		});
		setup.insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			tediId: null,
		});
		setup.insertCertification("candidate");
		await expect(
			updateSkillEntry(
				setup.db,
				"candidate",
				{ lifecycleState: "active" },
				operatorForce,
			),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		expect(setup.skillRow("candidate").lifecycleState).toBe("draft");
	});

	it("reports a concurrent timestamp change even when promotion has an eval gate", async () => {
		const setup = fixture({
			onPrepare: (query) => {
				if (query.startsWith('update "skill_entries"'))
					setup.sqlite.exec(
						"UPDATE skill_entries SET updated_at = '2026-07-02T00:00:00.000Z'",
					);
			},
		});
		setup.insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			files: null,
		});
		await expect(
			updateSkillEntry(setup.db, "candidate", { lifecycleState: "active" }),
		).rejects.toMatchObject({
			details: { from: "draft", to: "active", rule: "concurrent_change" },
		});
		expect(setup.skillRow("candidate").lifecycleState).toBe("draft");
	});

	it("does not reuse certification when changing content in the promotion write", async () => {
		const { db, insertSkill, insertCertification } = fixture();
		insertSkill({ id: "candidate", lifecycleState: "draft", tediId: null });
		insertCertification("candidate");
		await expect(
			updateSkillEntry(
				db,
				"candidate",
				{ lifecycleState: "active", content: "# Changed", mcpAppBindings: {} },
				operatorForce,
			),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
	});
});

describe("layer TTL sweep batching", () => {
	it("archives more than one chunk within D1's parameter cap", async () => {
		const { db, insertSkill } = fixture();
		for (let index = 0; index < 120; index += 1)
			insertSkill({ id: `draft-${index}`, lifecycleState: "draft" });
		const result = await sweepExpiredDraftSkills(db, {
			now: new Date("2026-07-20T00:00:00.000Z"),
		});
		expect(result.archived).toBe(120);
	});

	it("preserves a draft used after selection", async () => {
		const setup = fixture({
			onPrepare: (query) => {
				if (query.startsWith('update "skill_entries"'))
					setup.sqlite.exec("UPDATE skill_entries SET success_count = 1");
			},
		});
		setup.insertSkill({ id: "candidate", lifecycleState: "draft" });
		const result = await sweepExpiredDraftSkills(setup.db, {
			now: new Date("2026-07-20T00:00:00.000Z"),
		});
		expect(result.entries).toEqual([]);
		expect(setup.skillRow("candidate").lifecycleState).toBe("draft");
	});
});

it("requires eval when promoting an existing baseline without a lifecycle change", async () => {
	const { db, sqlite, insertSkill, insertCertification } = fixture();
	insertSkill({ id: "baseline", lifecycleState: "active", tediId: null });
	sqlite.exec(
		"UPDATE skill_entries SET pace_layer = 'differentiation', visibility = 'org'",
	);
	const promote = () =>
		updateSkillEntry(
			db,
			"baseline",
			{ revisionReasoning: "Promote current baseline" },
			{ promotion: true },
		);
	await expect(promote()).rejects.toMatchObject({
		details: { rule: "pace_layer_requires_eval" },
	});
	insertCertification("baseline");
	await promote();
	expect(
		sqlite
			.prepare(
				"SELECT revision_reasoning FROM skill_entries WHERE id = 'baseline'",
			)
			.get()?.revision_reasoning,
	).toBe("Promote current baseline");
});
