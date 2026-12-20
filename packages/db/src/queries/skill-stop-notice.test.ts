import { decisionFeedItems } from "@tedix/api-contract/utils/activity-feed-items";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { updateSkillEntry } from "./cognitive/skill-crud";
import {
	SKILL_STOPPED_SCHEMA,
	plainSkillStopReason,
	raiseSkillStoppedNotice,
} from "./skill-stop-notice";
import { recordSkillRunOutcome } from "./skill-usage";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";

const T0 = "2026-11-07T08:00:00.000Z";
const SKILL = "3f2e8e1a-a21d-44b7-ba8a-13d089160185";

async function seed(options: { tediOwner?: string | null } = {}) {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Willowbrook','willowbrook');
		INSERT INTO organizations(id,name,slug) VALUES('other','Other','other');
		INSERT INTO users(id,email) VALUES('u-owner','owner@example.com');
		INSERT INTO users(id,email) VALUES('u-pat','pat@example.com');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m1','org','d-owner','u-owner','owner@example.com','owner','active');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m2','org','d-pat','u-pat','pat@example.com','member','active');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('p-old','org','OLD','Oldest','2026-01-01T00:00:00.000Z');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('p-other','other','OTH','Other','2026-01-01T00:00:00.000Z');
	`);
	await engine.query(
		"INSERT INTO tedis (id, organization_id, name, slug, status, owner_user_id) VALUES ('tedi', 'org', 'Researcher', 'researcher', 'active', $1)",
		[options.tediOwner === undefined ? "d-pat" : options.tediOwner],
	);
	await engine.exec(
		"INSERT INTO projects(id,org_id,key,name,lead_tedi_id,created_at) VALUES('p-research','org','RES','Research','tedi','2026-06-01T00:00:00.000Z')",
	);
	await engine.query(
		"INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, content, lifecycle_state) VALUES ($1, 'org', 'tedi', 'Daily research', 'daily-research', '# Daily research', 'active')",
		[SKILL],
	);
	await engine.query(
		"INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, enabled, next_fire_at, last_fire_at) VALUES ('timer', 'org', $1, 'tedi', '0 8 * * *', '{}', true, '2026-11-08T08:00:00.000Z', $2)",
		[SKILL, T0],
	);
	return {
		engine,
		db,
		failRun: (id: string, error: string, workItemId?: string) =>
			engine.query(
				`INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, error, created_by, work_item_id, started_at, completed_at)
				 VALUES ($1, 'org', $2, 'tedi', $3, 'production', 'failed', $4, 'schedule', $5, $6, $6)`,
				[id, SKILL, `wf-${id}`, error, workItemId ?? null, T0],
			),
		notices: async () =>
			(
				await engine.query<{
					id: string;
					prompt: string;
					subject: string;
					metadata: unknown;
				}>(
					"SELECT id, target_id, project_id, work_item_id, subject, prompt, status, metadata FROM work_interactions WHERE metadata->>'schema' = $1",
					[SKILL_STOPPED_SCHEMA],
				)
			).rows,
		lifecycle: async () =>
			(
				await engine.query<{ lifecycle_state: string }>(
					"SELECT lifecycle_state FROM skill_entries WHERE id = $1",
					[SKILL],
				)
			).rows[0]?.lifecycle_state,
	};
}

describe("skill stopped notice", () => {
	it("keeps the schedule active and tells the owner in Activity after failed scheduled runs", async () => {
		const { engine, db, failRun, notices, lifecycle } = await seed();
		await updateSkillEntry(
			db,
			SKILL,
			{
				content: "# Daily research\nUpdated instructions",
				revision: 2,
			},
			{ organizationId: "org" },
		);
		expect(await lifecycle()).toBe("active");
		for (const id of ["run-1", "run-2"]) {
			await failRun(id, "Error: The news source returned 401. Sign in again.");
			await recordSkillRunOutcome(db, id);
		}
		expect(await lifecycle()).toBe("active");
		expect(await notices()).toHaveLength(0);

		await failRun(
			"run-3",
			"Error: The news source returned 401. Sign in again.\n    at fetchNews (workflow.ts:12)",
		);
		await recordSkillRunOutcome(db, "run-3");
		expect(await lifecycle()).toBe("active");
		expect(
			(
				await engine.query(
					"SELECT enabled FROM skill_schedules WHERE skill_id = $1",
					[SKILL],
				)
			).rows[0],
		).toMatchObject({ enabled: true });
		const [notice] = await notices();
		expect(await notices()).toHaveLength(1);
		expect(notice).toMatchObject({
			target_id: "u-pat",
			// No Work Item on the run: the project this tedi leads carries it.
			project_id: "p-research",
			work_item_id: null,
			status: "open",
			subject: "“Daily research” needs review after 3 failed runs in a row",
		});
		expect(notice!.prompt).toContain(
			"- Last error: The news source returned 401. Sign in again.",
		);
		expect(notice!.prompt).not.toContain("workflow.ts");
		expect(notice!.prompt).toContain(`[open the skill](/skills/${SKILL})`);
		expect(notice!.metadata).toMatchObject({
			skillId: SKILL,
			stopCause: "failed_runs",
			failedRuns: 3,
			runId: "run-3",
		});

		// The owner's inbox is what Activity and Decisions read.
		const inbox = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "user",
			targetId: "u-pat",
			states: ["open"],
			observedAt: T0,
		});
		expect(inbox.data).toHaveLength(1);
		const row = inbox.data[0]!;
		// The API serves the row's created time as `requestedAt`.
		const [entry] = decisionFeedItems(
			[
				{
					...row,
					request: { ...row.request, requestedAt: row.request.createdAt },
				},
			] as unknown as Parameters<typeof decisionFeedItems>[0],
			new Date(T0),
		);
		expect(entry).toMatchObject({
			kind: "decision",
			at: row.request.createdAt,
			projectId: "p-research",
			needsAction: true,
			sentence: "“Daily research” needs review after 3 failed runs in a row",
			source: `/work/interactions/${notice!.id}`,
		});
		expect(entry!.explanation).toContain("What to do next");

		// More failures, and the scheduler pausing the timer at its next fire,
		// are the same stop: the owner is not told again.
		await failRun("run-4", "Error: still 401");
		await recordSkillRunOutcome(db, "run-4");
		expect(
			await raiseSkillStoppedNotice(db, {
				organizationId: "org",
				skillId: SKILL,
				cause: { kind: "inactive" },
				now: "2026-11-08T08:00:00.000Z",
			}),
		).toEqual({ raised: false, reason: "already_told" });
		expect(await notices()).toHaveLength(1);
	});

	it("tells the organization owner for a shared tedi and files it on the run's Work Item", async () => {
		const { engine, db, failRun, notices } = await seed({ tediOwner: null });
		await engine.query(
			"INSERT INTO work_items (id, org_id, title, disposition, project_id, created_at, updated_at, admission_spec_revision) VALUES ('work', 'org', 'Morning brief', 'accepted', 'p-old', $1, $1, 'revision-1')",
			[T0],
		);
		for (const id of ["run-1", "run-2", "run-3"]) {
			await failRun(id, "The sheet could not be opened", "work");
			await recordSkillRunOutcome(db, id);
		}
		expect(await notices()).toHaveLength(1);
		expect((await notices())[0]).toMatchObject({
			target_id: "u-owner",
			work_item_id: "work",
			project_id: null,
		});
	});

	it("does not tell anyone when the schedule was already turned off by hand", async () => {
		const { engine, db, failRun, notices, lifecycle } = await seed();
		await engine.exec("UPDATE skill_schedules SET enabled=false");
		for (const id of ["run-1", "run-2", "run-3"]) {
			await failRun(id, "The sheet could not be opened");
			await recordSkillRunOutcome(db, id);
		}
		expect(await lifecycle()).toBe("active");
		expect(await notices()).toHaveLength(0);
	});

	it("tells the owner once when the scheduler pauses the timer of a skill that is not turned on", async () => {
		const { engine, db, notices } = await seed();
		await engine.exec("UPDATE skill_entries SET lifecycle_state='draft'");
		const input = {
			organizationId: "org",
			skillId: SKILL,
			cause: { kind: "inactive" as const },
			now: "2026-11-08T08:00:00.000Z",
		};
		expect(await raiseSkillStoppedNotice(db, input)).toMatchObject({
			raised: true,
			recipientUserId: "u-pat",
		});
		expect(await raiseSkillStoppedNotice(db, input)).toEqual({
			raised: false,
			reason: "already_told",
		});
		expect(await notices()).toHaveLength(1);
		expect((await notices())[0]!.subject).toContain("Daily research");
		// Another organization's skill id finds nothing here.
		expect(
			await raiseSkillStoppedNotice(db, { ...input, organizationId: "other" }),
		).toEqual({ raised: false, reason: "not_scheduled" });
	});

	it("reduces a run error to one readable line", () => {
		expect(plainSkillStopReason("TypeError: fetch failed\n    at run")).toBe(
			"fetch failed",
		);
		expect(plainSkillStopReason("x".repeat(400))).toHaveLength(300);
	});
});
