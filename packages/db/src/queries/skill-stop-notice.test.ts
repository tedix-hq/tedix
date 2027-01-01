import { signInIdentities } from "../test/sign-in-identity";
import { decisionFeedItems } from "@tedix/api-contract/utils/activity-feed-items";
import { interactionDeckRoute } from "@tedix/api-contract/utils/deck-routing";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	SKILL_STOPPED_SCHEMA,
	raiseSkillStoppedNotice,
} from "./skill-stop-notice";
import { recordSkillRunOutcome } from "./skill-usage";
import { createSkillRunFailedWorkItem } from "./skill-runs/terminal";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { respondToWorkInteraction } from "./work-items/interaction-responses";

const T0 = "2026-11-07T08:00:00.000Z";
const SKILL = "3f2e8e1a-a21d-44b7-ba8a-13d089160185";

async function seed(
	options: { tediOwner?: string | null; cron?: string } = {},
) {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Willowbrook','willowbrook');
		INSERT INTO organizations(id,name,slug) VALUES('other','Other','other');
		INSERT INTO users(id,email) VALUES('u-owner','owner@example.com');
		INSERT INTO users(id,email) VALUES('u-pat','pat@example.com');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES('m1','org','u-owner','owner@example.com','owner','active');
		${signInIdentities({ "u-owner": "d-owner" })}
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES('m2','org','u-pat','pat@example.com','member','active');
		${signInIdentities({ "u-pat": "d-pat" })}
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
		"INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, enabled, next_fire_at, last_fire_at) VALUES ('timer', 'org', $1, 'tedi', $2, '{}', true, '2026-11-08T08:00:00.000Z', $3)",
		[SKILL, options.cron ?? "0 8 * * *", T0],
	);
	return {
		engine,
		db,
		recordRun: async (
			id: string,
			error: string | null,
			workItemId?: string,
			createdBy = "schedule",
			reportFailure = false,
		) => {
			await engine.query(
				`INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, error, created_by, work_item_id, started_at, completed_at)
				 VALUES (1, $1, 'org', $2, 'tedi', $3, 'production', $4, $5, $6, $7, $8, $8)`,
				[
					id,
					SKILL,
					`wf-${id}`,
					error === null ? "completed" : "failed",
					error,
					createdBy,
					workItemId ?? null,
					T0,
				],
			);
			const stamp = recordSkillRunOutcome(db, id);
			if (!reportFailure) {
				await stamp;
				return;
			}
			await Promise.all([
				stamp,
				createSkillRunFailedWorkItem(
					{ db, env: {} },
					{
						orgId: "org",
						run: {
							id,
							skillId: SKILL,
							tediId: "tedi",
							skillSlug: "daily-research",
							workflowInstanceId: `wf-${id}`,
						},
						createdBy,
						epoch: 0,
						errorPreview: error,
						observedAt: T0,
					},
				),
			]);
		},
		proposals: async () =>
			(
				await engine.query(
					"SELECT title FROM work_items WHERE source_intent_id = $1",
					[`skill-run-failed:${SKILL}`],
				)
			).rows,
		notices: async () =>
			(
				await engine.query<{
					id: string;
					prompt: string;
					metadata: unknown;
				}>(
					"SELECT id, target_id, project_id, work_item_id, prompt, metadata FROM work_interactions WHERE metadata->>'schema' = $1",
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
	it("files one daily notice when the outcome and proposal recorders run together", async () => {
		const { db, recordRun, notices, proposals } = await seed();
		await recordRun("run-1", "Source unavailable", undefined, "schedule", true);
		expect(await proposals()).toEqual([]);
		expect(await notices()).toMatchObject([
			{
				target_id: "u-pat",
				prompt: expect.stringContaining("Reason: Source unavailable"),
				metadata: { runId: "run-1" },
			},
		]);
		expect((await notices())[0]?.prompt).toContain("](/work/runs/run-1)");

		// While that notice is open, the next day and a retry add nothing.
		await recordRun("run-2", "Still down", undefined, "schedule", true);
		await recordRun("retry", "Still down", undefined, "user:pat", true);
		expect(await notices()).toHaveLength(1);
		expect(await proposals()).toEqual([]);

		await respondToWorkInteraction(db, {
			id: crypto.randomUUID(),
			orgId: "org",
			interactionId: (await notices())[0]!.id,
			expectedVersion: 1,
			responder: { type: "user", id: "u-pat" },
			responseKind: "coordination_update",
			body: "Seen",
			resolvesRequest: true,
			now: T0,
		});
		await recordRun("run-3", "Still down", undefined, "schedule", true);
		expect(await proposals()).toHaveLength(1);
	});

	it("tells a cover while one is named, then the usual person again", async () => {
		const { engine, db, recordRun, notices } = await seed();
		await recordRun("run-1", "Source unavailable");
		await engine.exec(
			"UPDATE skill_schedules SET cover_user_id='u-owner', cover_until='2099-01-01T00:00:00.000Z'",
		);
		// The streak the usual person already heard of is news to the cover.
		await recordRun("run-2", "Still down");
		await recordRun("run-3", "Still down");
		expect(await notices()).toMatchObject([
			{ target_id: "u-pat" },
			{
				target_id: "u-owner",
				prompt: expect.stringContaining("You are covering this schedule"),
			},
		]);

		// The usual person read theirs; the cover's open one must not silence them.
		await respondToWorkInteraction(db, {
			id: crypto.randomUUID(),
			orgId: "org",
			interactionId: (await notices())[0]!.id,
			expectedVersion: 1,
			responder: { type: "user", id: "u-pat" },
			responseKind: "coordination_update",
			body: "Seen",
			resolvesRequest: true,
			now: T0,
		});
		// It has run since, so a later stop is news.
		await engine.exec(
			"UPDATE skill_schedules SET last_fire_at='2099-01-01T00:00:00.000Z'",
		);
		await raiseSkillStoppedNotice(db, {
			organizationId: "org",
			skillId: SKILL,
			cause: { kind: "inactive" },
			now: "2099-01-02T00:00:00.000Z",
		});
		expect(await notices()).toContainEqual(
			expect.objectContaining({
				target_id: "u-pat",
				prompt: expect.not.stringContaining("You are covering"),
				metadata: expect.objectContaining({ stopCause: "inactive" }),
			}),
		);
	});

	it.each([
		["*/15 * * * *", "schedule"],
		["0 8 * * *", "user:pat"],
	])(
		"keeps the proposal for an uncovered failure (%s, %s)",
		async (cron, source) => {
			const { recordRun, notices, proposals } = await seed({ cron });
			await recordRun("run-1", "Source unavailable", undefined, source, true);
			expect(await notices()).toHaveLength(0);
			expect(await proposals()).toEqual([
				{ title: "Skill run failed: daily-research" },
			]);
		},
	);

	it("puts the first weekly failure in the owner's inbox and starts a new streak after success", async () => {
		const { engine, db, recordRun, notices, lifecycle } = await seed({
			cron: "0 8 * * 1",
		});
		await engine.exec("UPDATE skill_entries SET lifecycle_state='proven'");
		await recordRun(
			"manual-fail",
			"Error: manual run failed",
			undefined,
			"user",
		);
		expect(await notices()).toHaveLength(0);

		await recordRun(
			"run-1",
			"Error: The news source returned 401. Sign in again.\n    at fetchNews (workflow.ts:12)",
		);
		expect(await lifecycle()).toBe("proven");
		expect(
			(
				await engine.query(
					"SELECT enabled FROM skill_schedules WHERE skill_id = $1",
					[SKILL],
				)
			).rows[0],
		).toMatchObject({ enabled: true });
		const [notice] = await notices();
		expect(notice).toMatchObject({ work_item_id: null });
		expect(notice!.prompt).toContain(
			"The news source returned 401. Sign in again.",
		);
		expect(notice!.prompt).not.toContain("workflow.ts");
		expect(notice!.prompt).toContain(`“Daily research”`);
		expect(notice!.prompt).toContain(`](/work/runs/run-1)`);
		expect(notice!.metadata).toMatchObject({
			skillId: SKILL,
			stopCause: "failed_runs",
			failedRuns: 1,
			runId: "run-1",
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
			projectId: "p-research",
			needsAction: true,
			source: `/work/interactions/${notice!.id}`,
		});

		// Any other route is on no page, so the owner would never be told.
		expect(
			interactionDeckRoute(row.request, undefined, undefined, new Date(T0))
				.route.destination,
		).toBe("deck");

		await recordRun("run-2", "Error: still 401");
		expect(
			await raiseSkillStoppedNotice(db, {
				organizationId: "org",
				skillId: SKILL,
				cause: { kind: "inactive" },
				now: "2026-11-08T08:00:00.000Z",
			}),
		).toEqual({ raised: false, reason: "already_told" });
		expect(await notices()).toHaveLength(1);

		await recordRun("manual-recovery", null, undefined, "user");
		await recordRun("run-3", "Error: source unavailable");
		expect((await notices()).map((row) => row.metadata)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ failedRuns: 1, runId: "run-1" }),
				expect.objectContaining({ failedRuns: 1, runId: "run-3" }),
			]),
		);
		expect(await notices()).toHaveLength(2);
	});

	it("waits for three consecutive failures on a 15-minute schedule", async () => {
		const { engine, db, recordRun, notices, lifecycle } = await seed({
			cron: "*/15 * * * *",
		});
		await engine.exec("UPDATE skill_entries SET lifecycle_state='proven'");
		const failure = "The news source could not be reached.";
		await recordRun("before-success", failure);
		await recordRun("success", null);
		await recordRun("run-1", failure);
		await recordRun("run-2", failure);
		expect(await lifecycle()).toBe("proven");
		expect(await notices()).toHaveLength(0);

		await recordRun("run-3", failure);
		expect(await lifecycle()).toBe("active");
		const rows = await notices();
		expect(rows).toMatchObject([
			{ metadata: { failedRuns: 3, runId: "run-3" } },
		]);

		// Dismissing the notice doesn't end the streak.
		await respondToWorkInteraction(db, {
			id: crypto.randomUUID(),
			orgId: "org",
			interactionId: rows[0]!.id,
			expectedVersion: 1,
			responder: { type: "user", id: "u-pat" },
			responseKind: "coordination_update",
			body: "Seen",
			resolvesRequest: true,
			now: new Date().toISOString(),
		});
		await recordRun("run-4", failure);
		expect(await notices()).toHaveLength(1);
	});

	it("tells the organization owner for a shared tedi and files it on the run's Work Item", async () => {
		const { engine, recordRun, notices } = await seed({ tediOwner: null });
		await engine.query(
			"INSERT INTO work_items (id, org_id, title, disposition, project_id, created_at, updated_at, admission_spec_revision) VALUES ('work', 'org', 'Morning brief', 'accepted', 'p-old', $1, $1, 'revision-1')",
			[T0],
		);
		const longError = `The sheet could not be opened: ${"x".repeat(400)}`;
		await recordRun("run-1", longError, "work");
		const rows = await notices();
		expect(rows).toMatchObject([
			{
				target_id: "u-owner",
				work_item_id: "work",
				project_id: null,
			},
		]);
		expect(rows[0]!.prompt).not.toContain(longError);
	});

	it("does not tell anyone when the schedule was already turned off by hand", async () => {
		const { engine, recordRun, notices, lifecycle } = await seed();
		await engine.exec("UPDATE skill_schedules SET enabled=false");
		await recordRun("run-1", "The sheet could not be opened");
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
		// Another organization's skill id finds nothing here.
		expect(
			await raiseSkillStoppedNotice(db, { ...input, organizationId: "other" }),
		).toEqual({ raised: false, reason: "not_scheduled" });
	});
});
