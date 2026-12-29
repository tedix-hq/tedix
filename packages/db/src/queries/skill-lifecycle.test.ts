import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { createSkillEntry, updateSkillEntry } from "./cognitive/skill-crud";
import { sweepExpiredDraftSkills } from "./skill-draft-sweep";
import {
	clampLifecycleToTediForceCeiling,
	nextSkillLifecycleState,
} from "./skill-lifecycle-rules";
import { SkillPaceLayerOverrideError } from "./skill-pace-layer";

const operatorForce = {
	force: true,
	forceAuthority: { kind: "operator" },
} as const;
const reviewerForce = {
	force: true,
	forceAuthority: { kind: "tedi", tediId: "tedi-reviewer" },
} as const;

async function fixture(competingSql?: (query: string) => string | undefined) {
	const pendingWrites: Promise<void>[] = [];
	const { db, close, engine } = await createMigratedPostgres((query) => {
		const statement = competingSql?.(query);
		if (statement) pendingWrites.push(engine.exec(statement));
	});
	onTestFinished(async () => {
		try {
			await Promise.all(pendingWrites);
		} finally {
			await close();
		}
	});
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other'), ('org-other', 'Foreign', 'foreign');
		INSERT INTO policy_packs (id, organization_id, name, slug, published_at, definition)
		VALUES ('policy-1', 'org-1', 'Policy', 'policy', '2026-07-01',
		        '{"paceLayerPolicy":{"differentiation":{"evalRequired":false},"record":{"evalRequired":false}}}');
		INSERT INTO tedis (id, organization_id, name, slug, policy_pack_id)
		VALUES ('tedi-1', 'org-1', 'First', 'first', 'policy-1'),
		       ('tedi-2', 'org-1', 'Second', 'second', NULL),
		       ('tedi-author', 'org-1', 'Author', 'author', 'policy-1'),
		       ('tedi-reviewer', 'org-1', 'Reviewer', 'reviewer', NULL);
	`);
	const insertSkill = async (row: {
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
		await engine.query(
			`INSERT INTO skill_entries (
					id, organization_id, tedi_id, title, slug, content,
					success_count, lifecycle_state, created_at, updated_at,
					last_used_at, tags, proposed_by_tedi_id, files
				) VALUES ($1, $2, $3, 'Deploy reconciler', $4, '# Skill', $5, $6, $7, $8, $9, to_jsonb($10::text[]), $11, $12)`,
			[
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
				row.tags ?? null,
				row.proposedByTediId ?? null,
				row.files === undefined
					? { "scripts/workflow.ts": "export default {}" }
					: row.files,
			],
		);
	};

	let eventSeq = 0;
	const insertEvent = async (row: {
		skillId: string;
		outcome: "success" | "failure";
		source?: "workflow_run" | "muscle_memory" | "direct";
		organizationId?: string;
		createdAt?: string;
	}) => {
		eventSeq += 1;
		await engine.query(
			`INSERT INTO skill_usage_events (
					id, organization_id, tedi_id, skill_id, run_id, execution_epoch,
					source, outcome, created_at
				) VALUES ($1, $2, 'tedi-1', $3, $4, 0, $5, $6, $7)`,
			[
				`event-${eventSeq}`,
				row.organizationId ?? "org-1",
				row.skillId,
				`run-${eventSeq}`,
				row.source ?? "workflow_run",
				row.outcome,
				row.createdAt ??
					`2026-07-10T00:00:${String(eventSeq).padStart(2, "0")}.000Z`,
			],
		);
	};

	const skillRow = async (id: string) => {
		const {
			rows: [skill],
		} = await engine.query<{
			content: string;
			lifecycleState: string;
			revision: number;
			paceLayer: string | null;
		}>(
			`SELECT content, lifecycle_state AS "lifecycleState", revision::int,
		          pace_layer AS "paceLayer" FROM skill_entries WHERE id = $1`,
			[id],
		);
		return skill!;
	};

	const insertCertification = (skillId: string, revision = 1) =>
		engine.query(
			`INSERT INTO skill_runs (id, organization_id, skill_id, skill_revision, status, result,
			                         tedi_id, workflow_instance_id, runtime_environment)
			 VALUES ('eval', 'org-1', $1, $2, 'completed', '{"certification":{"passed":true}}',
			         'tedi-1', 'eval-workflow', 'production')`,
			[skillId, revision],
		);

	return {
		engine,
		db,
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
		const { db, skillRow } = await fixture();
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
		expect(await skillRow(input.id)).toMatchObject({
			lifecycleState: "draft",
			paceLayer: "innovation",
		});
	});

	it("activates an executable draft only after a verified success", async () => {
		const { db, insertSkill, insertEvent, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "draft" });
		const activate = () =>
			updateSkillEntry(db, "skill-1", { lifecycleState: "active" });
		const requiresEvidence = { details: { rule: "active_requires_success" } };
		await expect(activate()).rejects.toMatchObject(requiresEvidence);
		await insertEvent({ skillId: "skill-1", outcome: "failure" });
		await expect(activate()).rejects.toMatchObject(requiresEvidence);
		await insertEvent({
			skillId: "skill-1",
			outcome: "success",
			source: "direct",
		});
		await expect(activate()).rejects.toMatchObject(requiresEvidence);
		expect((await skillRow("skill-1")).lifecycleState).toBe("draft");

		await insertEvent({ skillId: "skill-1", outcome: "success" });
		await activate();
		expect(await skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			paceLayer: "differentiation",
		});
	});

	it("requires five verified successes and two consecutive successes after failures", async () => {
		const { db, insertSkill, insertEvent, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "active" });
		const promote = () =>
			updateSkillEntry(db, "skill-1", { lifecycleState: "proven" });
		const success = () =>
			insertEvent({ skillId: "skill-1", outcome: "success" });
		for (let i = 0; i < 4; i++) await success();
		await expect(promote()).rejects.toMatchObject({
			details: { rule: "proven_requires_successes" },
		});

		await success();
		await insertEvent({ skillId: "skill-1", outcome: "failure" });
		for (let i = 0; i < 10; i++) {
			await insertEvent({
				skillId: "skill-1",
				outcome: "success",
				source: "direct",
			});
		}
		const requiresRecovery = { details: { rule: "proven_requires_recovery" } };
		await expect(promote()).rejects.toMatchObject(requiresRecovery);
		await success();
		await expect(promote()).rejects.toMatchObject(requiresRecovery);
		expect((await skillRow("skill-1")).lifecycleState).toBe("active");

		await success();
		await promote();
		expect((await skillRow("skill-1")).lifecycleState).toBe("proven");
	});

	it("activates instruction-only skills without evidence but still gates proven", async () => {
		const { db, insertSkill, skillRow } = await fixture();
		await insertSkill({
			id: "skill-1",
			lifecycleState: "draft",
			files: { "references/guide.md": "# Guide" },
		});
		await updateSkillEntry(db, "skill-1", { lifecycleState: "active" });
		expect((await skillRow("skill-1")).lifecycleState).toBe("active");
		await expect(
			updateSkillEntry(db, "skill-1", { lifecycleState: "proven" }),
		).rejects.toMatchObject({ details: { rule: "proven_requires_successes" } });
	});

	it.each(["add", "remove"])(
		"cannot %s a workflow to bypass activation evidence",
		async (edit) => {
			const { db, insertSkill, skillRow } = await fixture();
			const workflow = { "scripts/workflow.ts": "export default {}" };
			await insertSkill({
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
			expect((await skillRow("skill-1")).lifecycleState).toBe("draft");
		},
	);

	it("force promotion without a named authority fails closed", async () => {
		const { db, insertSkill } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "draft" });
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
		const { db, insertSkill, skillRow } = await fixture();
		await insertSkill({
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
		expect((await skillRow("skill-1")).lifecycleState).toBe("active");
	});

	it("force promotion by the scoped tedi is rejected when authorship is unrecorded (pre-authorship fallback)", async () => {
		const { db, insertSkill } = await fixture();
		// insertSkill scopes every row to 'tedi-1'; proposed_by_tedi_id stays null.
		await insertSkill({ id: "skill-1", lifecycleState: "draft" });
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
		const { db, engine, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "active" });
		const content =
			'---\nname: nightly\ncapabilities:\n  schedule:\n    cron: "0 8 * * *"\n---\n# Keep this body\n';
		await engine.query(
			"UPDATE skill_entries SET content = $1 WHERE id = 'skill-1'",
			[content],
		);
		await engine.exec(
			"INSERT INTO skill_schedules (id, skill_id, organization_id, tedi_id, cron, params, next_fire_at) VALUES ('timer', 'skill-1', 'org-1', 'tedi-1', '0 8 * * *', '{}', '2026-07-16')",
		);
		await updateSkillEntry(db, "skill-1", {
			lifecycleState: "archived",
			revision: 2,
		});
		expect(await skillRow("skill-1")).toMatchObject({
			lifecycleState: "archived",
			revision: 2,
		});
		expect((await skillRow("skill-1")).content).toContain("enabled: false");
		expect((await skillRow("skill-1")).content).toContain(
			"---\n# Keep this body\n",
		);
		expect(
			(await engine.query("SELECT enabled FROM skill_schedules")).rows[0],
		).toEqual({ enabled: false });
		await updateSkillEntry(db, "skill-1", { lifecycleState: "draft" });
		expect((await skillRow("skill-1")).content).toContain("enabled: false");
		expect(
			(await engine.query("SELECT enabled FROM skill_schedules")).rows[0],
		).toEqual({ enabled: false });
	});

	it("rolls back the archive revision when pausing its timer fails", async () => {
		const { db, engine, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "active" });
		await engine.exec(`
			INSERT INTO skill_schedules (id, skill_id, organization_id, tedi_id, cron, params, next_fire_at) VALUES ('timer', 'skill-1', 'org-1', 'tedi-1', '0 8 * * *', '{}', '2026-07-16');
			CREATE FUNCTION refuse_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'pause failed'; END $$;
			CREATE TRIGGER refuse_pause BEFORE UPDATE ON skill_schedules FOR EACH ROW EXECUTE FUNCTION refuse_pause();
		`);
		await expect(
			updateSkillEntry(db, "skill-1", {
				lifecycleState: "archived",
				revision: 2,
			}),
		).rejects.toThrow();
		expect(await skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			revision: 1,
		});
	});

	it("reports a concurrent revision change when archiving an active skill", async () => {
		const setup = await fixture((query) =>
			/^update "skill_entries"/i.test(query)
				? "UPDATE skill_entries SET revision = 2 WHERE id = 'skill-1'"
				: undefined,
		);
		await setup.insertSkill({ id: "skill-1", lifecycleState: "active" });
		await expect(
			updateSkillEntry(setup.db, "skill-1", { lifecycleState: "archived" }),
		).rejects.toMatchObject({
			message: expect.stringMatching(/concurrent/i),
			details: { from: "active", to: "archived", rule: "concurrent_change" },
		});
		expect(await setup.skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			revision: 2,
		});
	});

	it("does not archive or pause a skill outside the requested organization", async () => {
		const { db, engine, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "active" });
		await engine.exec(
			"INSERT INTO skill_schedules (id, skill_id, organization_id, tedi_id, cron, params, next_fire_at) VALUES ('timer', 'skill-1', 'org-1', 'tedi-1', '0 8 * * *', '{}', '2026-07-16')",
		);
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "archived" },
			{ organizationId: "other-org" },
		);
		expect((await skillRow("skill-1")).lifecycleState).toBe("active");
		expect(
			(await engine.query("SELECT enabled FROM skill_schedules")).rows[0],
		).toEqual({ enabled: true });
	});

	it.each([
		["active", "proven"],
		["proven", "crystallized"],
	] as const)("rejects tedi force from %s to %s", async (from, to) => {
		const { db, insertSkill } = await fixture();
		await insertSkill({
			id: "skill-1",
			lifecycleState: from,
			proposedByTediId: "tedi-author",
		});
		await expect(
			updateSkillEntry(db, "skill-1", { lifecycleState: to }, reviewerForce),
		).rejects.toMatchObject({ details: { rule: "tedi_force_ceiling" } });
	});

	it("allows demotion and permits forced archival without promotion authority", async () => {
		const { db, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "proven" });
		await updateSkillEntry(db, "skill-1", { lifecycleState: "active" });
		expect((await skillRow("skill-1")).lifecycleState).toBe("active");
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "archived" },
			{ force: true },
		);
		expect((await skillRow("skill-1")).lifecycleState).toBe("archived");
	});

	it("operator force to crystallized is unaffected by the tedi ceiling", async () => {
		const { db, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "proven" });
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "crystallized" },
			operatorForce,
		);
		expect((await skillRow("skill-1")).lifecycleState).toBe("crystallized");
		expect((await skillRow("skill-1")).paceLayer).toBe("record");
	});

	it("tedi force on an AUTHORLESS entry fails closed (no proposer≠approver proof)", async () => {
		const { db, insertSkill } = await fixture();
		// Both authoring identities null: org-scoped row, no recorded proposer.
		await insertSkill({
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
		const { db, insertSkill } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "proven" });
		await expect(
			updateSkillEntry(db, "skill-1", { lifecycleState: "crystallized" }),
		).rejects.toMatchObject({ details: { rule: "crystallize_via_muscle" } });
	});

	it.each(["stale", "archived"] as const)(
		"gates executable revival from %s on verified success",
		async (lifecycleState) => {
			const { db, insertSkill } = await fixture();
			await insertSkill({ id: "skill-1", lifecycleState });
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
		const { db, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "active" });
		await expect(
			updateSkillEntry(db, "skill-1", { paceLayer: "record" }),
		).rejects.toBeInstanceOf(SkillPaceLayerOverrideError);
		expect((await skillRow("skill-1")).paceLayer).toBe("innovation");
		await updateSkillEntry(
			db,
			"skill-1",
			{ paceLayer: "record" },
			{ force: true },
		);
		expect((await skillRow("skill-1")).paceLayer).toBe("record");
	});

	it("an explicit forced override wins over auto-derivation in the same write", async () => {
		const { db, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "skill-1", lifecycleState: "draft" });
		await updateSkillEntry(
			db,
			"skill-1",
			{ lifecycleState: "active", paceLayer: "record" },
			operatorForce,
		);
		expect(await skillRow("skill-1")).toMatchObject({
			lifecycleState: "active",
			paceLayer: "record",
		});
	});
});

describe("sweepExpiredDraftSkills", () => {
	it("previews and archives only unused expired drafts in the selected organization", async () => {
		const { db, insertSkill, insertEvent, skillRow } = await fixture();
		await insertSkill({ id: "expired", lifecycleState: "draft" });
		await insertSkill({
			id: "fresh",
			lifecycleState: "draft",
			updatedAt: "2026-07-10T00:00:00.000Z",
		});
		await insertSkill({ id: "used", lifecycleState: "draft" });
		await insertEvent({ skillId: "used", outcome: "failure" });
		await insertSkill({
			id: "counted",
			lifecycleState: "draft",
			successCount: 2,
		});
		await insertSkill({
			id: "improvement",
			lifecycleState: "draft",
			tags: ["workflow-improvement"],
		});
		await insertSkill({
			id: "active",
			lifecycleState: "active",
			tags: ["flow-ephemeral"],
		});
		await insertSkill({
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
		expect((await skillRow("expired")).lifecycleState).toBe("draft");

		const result = await sweepExpiredDraftSkills(db, options);
		expect(result.entries.map((entry) => entry.id)).toEqual(["expired"]);
		expect(await skillRow("expired")).toMatchObject({
			lifecycleState: "archived",
			paceLayer: "innovation",
			revision: 2,
		});
		for (const id of ["fresh", "used", "counted", "foreign", "improvement"]) {
			expect((await skillRow(id)).lifecycleState).toBe("draft");
		}
		expect((await skillRow("active")).lifecycleState).toBe("active");
	});

	it("reviews only unused drafts and rechecks that the reviewed IDs are still safe to archive", async () => {
		const { db, engine, insertSkill, insertEvent, skillRow } = await fixture();
		for (const id of [
			"archive-me",
			"started-after-preview",
			"not-reviewed",
			"already-used",
			"scheduled",
		]) {
			await insertSkill({
				id,
				lifecycleState: "draft",
				tags: ["flow-ephemeral"],
				updatedAt: "2026-06-01T00:00:00.000Z",
			});
		}
		await insertEvent({ skillId: "already-used", outcome: "success" });
		await engine.exec(`INSERT INTO skill_schedules (id, skill_id, organization_id, tedi_id, cron, params, next_fire_at)
			VALUES ('timer', 'scheduled', 'org-1', 'tedi-1', '0 8 * * *', '{}', '2026-07-16')`);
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
		expect((await skillRow("archive-me")).lifecycleState).toBe("draft");
		await engine.exec(`INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, status, tedi_id, workflow_instance_id, runtime_environment)
			VALUES (1, 'new-run', 'org-1', 'started-after-preview', 'queued', 'tedi-1', 'new-workflow', 'production')`);
		const archived = await sweepExpiredDraftSkills(db, {
			...options,
			review: {
				action: "archive",
				ids: ["archive-me", "started-after-preview"],
			},
		});
		expect(archived.entries.map((row) => row.id)).toEqual(["archive-me"]);
		const { rows: entries } = await engine.query<{
			id: string;
			archived_from: unknown;
		}>(
			"SELECT id, archived_from FROM skill_entries WHERE lifecycle_state = 'archived'",
		);
		expect(entries.map((entry) => entry.id)).toEqual(["archive-me"]);
		expect(entries[0]!.archived_from).toEqual({
			lifecycleState: "draft",
			revision: 2,
			content: "# Skill",
			paceLayer: "innovation",
		});
	});

	it("archives a full reviewed batch and rejects oversized input", async () => {
		const { db, insertSkill } = await fixture();
		const ids = Array.from({ length: 50 }, (_, index) => `draft-${index}`);
		for (const id of ids) await insertSkill({ id, lifecycleState: "draft" });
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
	it("turns on saved instructions without certification, but still gates adding a workflow", async () => {
		const { db, insertSkill, skillRow } = await fixture();
		await insertSkill({
			id: "written",
			lifecycleState: "draft",
			tediId: null,
			files: null,
		});
		await expect(
			updateSkillEntry(
				db,
				"written",
				{
					lifecycleState: "active",
					files: { "scripts/workflow.ts": "export default {}" },
					revision: 2,
				},
				operatorForce,
			),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		await updateSkillEntry(
			db,
			"written",
			{ lifecycleState: "active", revision: 2 },
			operatorForce,
		);
		expect(await skillRow("written")).toMatchObject({
			lifecycleState: "active",
			paceLayer: "differentiation",
			revision: 2,
		});
	});

	it("honors the layer's certification policy for operator force", async () => {
		const { db, engine, insertSkill, insertCertification, skillRow } =
			await fixture();
		const promote = (id: string) =>
			updateSkillEntry(db, id, { lifecycleState: "active" }, operatorForce);
		await insertSkill({ id: "eval-optional", lifecycleState: "draft" });
		await promote("eval-optional");
		expect((await skillRow("eval-optional")).lifecycleState).toBe("active");

		await insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			tediId: null,
		});
		await insertCertification("candidate", 2);
		await expect(promote("candidate")).rejects.toMatchObject({
			details: { rule: "pace_layer_requires_eval" },
		});
		await engine.exec("UPDATE skill_runs SET skill_revision = 1");
		await promote("candidate");
		expect((await skillRow("candidate")).lifecycleState).toBe("active");
	});

	it("requires certification for manual layer moves and baseline promotion within a layer", async () => {
		const { db, engine, insertSkill } = await fixture();
		await insertSkill({ id: "candidate", lifecycleState: "active" });
		await engine.exec(
			"UPDATE skill_entries SET pace_layer = 'differentiation'",
		);
		await engine.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"differentiation":{"evalRequired":true},"record":{"evalRequired":true}}}'`,
		);
		await expect(
			updateSkillEntry(db, "candidate", { paceLayer: "record" }, operatorForce),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		await expect(
			updateSkillEntry(db, "candidate", { tediId: null, revision: 2 }),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		await engine.exec(
			`INSERT INTO skill_runs (id, organization_id, skill_id, skill_revision, status, result, tedi_id, workflow_instance_id, runtime_environment) VALUES ('eval', 'org-1', 'candidate', 1, 'completed', '{"certification":{"status":"passed"}}', 'tedi-1', 'eval-workflow', 'production')`,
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
		const { db, engine, insertSkill, skillRow } = await fixture();
		await insertSkill({ id: "rules", lifecycleState: "active", files: null });
		await insertSkill({
			id: "old-draft",
			lifecycleState: "draft",
			files: null,
		});
		await engine.exec(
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
		expect((await skillRow("rules")).lifecycleState).toBe("active");
	});

	it.each(["failed", "foreign", "failed-artifact"])(
		"rejects %s certification evidence",
		async (kind) => {
			const { db, engine, insertSkill } = await fixture();
			await insertSkill({
				id: "candidate",
				lifecycleState: "draft",
				tediId: null,
			});
			await engine.query(
				"INSERT INTO skill_runs (id, organization_id, skill_id, skill_revision, status, result, tedi_id, workflow_instance_id, runtime_environment) VALUES ('eval', $1, 'candidate', 1, $2, $3, 'tedi-1', 'eval-workflow', 'production')",
				[
					kind === "foreign" ? "org-other" : "org-1",
					kind === "failed" ? "failed" : "completed",
					'{"certification":{"status":"passed"}}',
				],
			);
			if (kind === "failed-artifact")
				await engine.exec(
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
	async function certificationRun(
		engine: Awaited<ReturnType<typeof createMigratedPostgres>>["engine"],
		artifacts: [path: string, outcome: string, attempt: number][],
	) {
		await engine.exec(
			`INSERT INTO skill_runs (id, organization_id, skill_id, skill_revision, status, result, tedi_id, workflow_instance_id, runtime_environment) VALUES ('eval', 'org-1', 'candidate', 1, 'completed', '{"mode":"check","certification":{"passed":true,"checks":7,"passedChecks":7},"writes":0}', 'tedi-1', 'eval-workflow', 'production')`,
		);
		const insert =
			"INSERT INTO skill_run_artifacts (id, run_id, path, outcome, attempt) VALUES ($1, 'eval', $2, $3, $4)";
		for (const [path, outcome, attempt] of artifacts) {
			await engine.query(insert, [`a:${path}`, path, outcome, attempt]);
			await engine.query(insert, [
				`t:${path}`,
				`timeline/${path}`,
				outcome,
				attempt,
			]);
		}
	}
	const activate = (db: Awaited<ReturnType<typeof fixture>>["db"]) =>
		updateSkillEntry(db, "candidate", {
			lifecycleState: "active",
			revision: 2,
		});

	it("activates a draft whose certification run retried a failed tool call and then passed", async () => {
		const { db, engine, insertSkill, insertEvent, skillRow } = await fixture();
		await insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			tediId: null,
		});
		await insertEvent({ skillId: "candidate", outcome: "success" });
		const step = "epochs/1/steps/read-inbox/1/attempts";
		await certificationRun(engine, [
			[`${step}/1.json`, "failure", 1],
			[`${step}/1/calls/run/1.json`, "failure", 1],
			[`${step}/2.json`, "success", 2],
			[`${step}/2/calls/run/1.json`, "success", 2],
		]);
		await activate(db);
		expect((await skillRow("candidate")).lifecycleState).toBe("active");
	});

	it.each([
		["the step never recovered", "failure"],
		["the workflow carried on past it", "success"],
	])("still refuses a failed tool call when %s", async (_case, stepOutcome) => {
		const { db, engine, insertSkill, insertEvent } = await fixture();
		await insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			tediId: null,
		});
		await insertEvent({ skillId: "candidate", outcome: "success" });
		const step = "epochs/1/steps/read-inbox/1/attempts";
		await certificationRun(engine, [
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
		const { db, engine, insertSkill, skillRow } = await fixture();
		await engine.exec(
			`UPDATE policy_packs SET definition = '{"paceLayerPolicy":{"innovation":{"draftTtlDays":3},"record":{"draftTtlDays":30}}}'`,
		);
		for (const id of ["short", "long", "fallback"])
			await insertSkill({
				id,
				lifecycleState: "draft",
				updatedAt: "2026-07-15T00:00:00.000Z",
			});
		await insertSkill({ id: "fallback-old", lifecycleState: "draft" });
		for (const [id, lastUsedAt] of [
			["ephemeral", "2026-07-15T00:00:00.000Z"],
			["recently-used", "2026-07-19T00:00:00.000Z"],
		] as const) {
			await insertSkill({
				id,
				lifecycleState: "draft",
				tags: ["flow-ephemeral"],
				successCount: 1,
				lastUsedAt,
			});
		}
		await engine.exec(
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
			expect((await skillRow(id)).lifecycleState).toBe("draft");
		}
	});
});

describe("eval promotion write predicate", () => {
	it("rechecks certification at the final update", async () => {
		const setup = await fixture((query) =>
			/^update "skill_entries"/i.test(query)
				? "UPDATE skill_runs SET status = 'failed'"
				: undefined,
		);
		await setup.insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			tediId: null,
		});
		await setup.insertCertification("candidate");
		await expect(
			updateSkillEntry(
				setup.db,
				"candidate",
				{ lifecycleState: "active" },
				operatorForce,
			),
		).rejects.toMatchObject({ details: { rule: "pace_layer_requires_eval" } });
		expect((await setup.skillRow("candidate")).lifecycleState).toBe("draft");
	});

	it("rejects instruction-only activation if a workflow is added before the write", async () => {
		const setup = await fixture((query) =>
			/^update "skill_entries"/i.test(query)
				? `UPDATE skill_entries SET files = '{"scripts/workflow.ts":"export default {}"}'`
				: undefined,
		);
		await setup.insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			files: null,
		});
		await expect(
			updateSkillEntry(setup.db, "candidate", { lifecycleState: "active" }),
		).rejects.toMatchObject({
			details: { from: "draft", to: "active", rule: "concurrent_change" },
		});
		expect((await setup.skillRow("candidate")).lifecycleState).toBe("draft");
	});

	it("does not reuse certification when changing content in the promotion write", async () => {
		const { db, insertSkill, insertCertification } = await fixture();
		await insertSkill({
			id: "candidate",
			lifecycleState: "draft",
			tediId: null,
		});
		await insertCertification("candidate");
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
	it("archives more than one chunk of drafts", async () => {
		const { db, insertSkill } = await fixture();
		for (let index = 0; index < 120; index += 1)
			await insertSkill({ id: `draft-${index}`, lifecycleState: "draft" });
		const result = await sweepExpiredDraftSkills(db, {
			now: new Date("2026-07-20T00:00:00.000Z"),
		});
		expect(result.archived).toBe(120);
	});

	it("preserves a draft used after selection", async () => {
		const setup = await fixture((query) =>
			/^update "skill_entries"/i.test(query)
				? "UPDATE skill_entries SET success_count = 1"
				: undefined,
		);
		await setup.insertSkill({ id: "candidate", lifecycleState: "draft" });
		const result = await sweepExpiredDraftSkills(setup.db, {
			now: new Date("2026-07-20T00:00:00.000Z"),
		});
		expect(result.entries).toEqual([]);
		expect((await setup.skillRow("candidate")).lifecycleState).toBe("draft");
	});
});

it("requires eval when promoting an existing baseline without a lifecycle change", async () => {
	const { db, engine, insertSkill, insertCertification } = await fixture();
	await insertSkill({ id: "baseline", lifecycleState: "active", tediId: null });
	await engine.exec(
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
	await insertCertification("baseline");
	await promote();
	expect(
		(
			await engine.query<{ revision_reasoning: string }>(
				"SELECT revision_reasoning FROM skill_entries WHERE id = 'baseline'",
			)
		).rows[0]?.revision_reasoning,
	).toBe("Promote current baseline");
});
