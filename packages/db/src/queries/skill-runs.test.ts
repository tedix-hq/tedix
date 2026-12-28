import type { SkillRunCostSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import type { NewTediCallCost } from "../schema/tedi-usage";
import {
	createPinnedSkillRun,
	createPinnedSkillRunWithinCap,
} from "./skill-runs/create";
import {
	getLatestReportedSkillRun,
	getSkillRun,
	listSkillRunSnapshotsForSkill,
	listScheduledWorkflowUsageBySkill,
} from "./skill-runs/reports";
import {
	listLatestSkillRunsForSkills,
	listSkillRunsByIds,
	listSkillRunsForOrg,
	listSkillRunsForSkill,
	listSkillRunsForTedi,
	listSkillWorkflowRetryCandidateRuns,
} from "./skill-runs/list";
import {
	retireSkillRunForRevocation,
	setSkillRunCostSummary,
} from "./skill-runs/lifecycle";
import {
	skillEntries,
	skillRuns,
	skillWorkflowSources,
} from "../schema-pg/tables/skills";
import { tediCallCosts } from "../schema-pg/tables/tedis";

type RunFixture = Pick<typeof skillRuns.$inferInsert, "id"> &
	Partial<typeof skillRuns.$inferInsert>;
type Environment = NonNullable<RunFixture["runtimeEnvironment"]>;

const summary: SkillRunCostSummary = {
	schemaVersion: 1,
	steps: 2,
	attempts: 3,
	retries: 1,
	toolCalls: 4,
	toolCallsByNamespace: { firecrawl: 4 },
	stepDurationMs: 123,
	wallMs: 456,
};

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi-1', 'org-1', 'First', 'first'), ('tedi-2', 'org-1', 'Second', 'second');
	`);
	const insertSkill = (
		id: string,
		lifecycleState: (typeof skillEntries.$inferInsert)["lifecycleState"] = "active",
		tags: string[] = [],
	) =>
		db.insert(skillEntries).values({
			id,
			organizationId: "org-1",
			title: id,
			content: "# Fixture skill",
			lifecycleState,
			tags,
		});
	const insert = async (...rows: RunFixture[]) => {
		for (const row of rows) {
			await engine.query(
				`INSERT INTO skill_entries (id, organization_id, title, content)
				 VALUES ($1, $2, $1, '') ON CONFLICT (id) DO NOTHING`,
				[row.skillId ?? "skill-1", row.organizationId ?? "org-1"],
			);
			await db.insert(skillRuns).values({
				organizationId: "org-1",
				skillId: "skill-1",
				tediId: "tedi-1",
				workflowInstanceId: `workflow-${row.id}`,
				runtimeEnvironment: "development",
				status: "running",
				skillRevision: 1,
				startedAt: "2026-07-12T00:00:00.000Z",
				...row,
			});
		}
	};
	const read = (id: string, environment: Environment = "development") =>
		getSkillRun(db, id, "org-1", environment);
	const setCost = (
		runId: string,
		epoch = 2,
		environment: Environment = "development",
		cost = summary,
	) => setSkillRunCostSummary(db, runId, "org-1", environment, epoch, cost);
	const retire = (
		runId: string,
		expectedExecutionEpoch: number,
		reason?: string,
		runtimeEnvironment: Environment = "development",
	) =>
		retireSkillRunForRevocation(db, {
			runId,
			organizationId: "org-1",
			runtimeEnvironment,
			expectedExecutionEpoch,
			reason,
		});
	return { db, insert, insertSkill, read, retire, setCost, engine };
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

it("groups scheduled receipt coverage and spend by skill without cross-tenant or non-scheduled usage", async () => {
	const { db, insert } = await fixture();
	const scheduled = { createdBy: "schedule", status: "completed" } as const;
	await insert(
		{ ...scheduled, id: "paid" },
		{ ...scheduled, id: "partial", status: "failed", executionEpoch: 2 },
		{ ...scheduled, id: "no-receipt" },
		{ ...scheduled, id: "other-skill", skillId: "skill-2" },
		{ ...scheduled, id: "other-org", organizationId: "org-2" },
		{ ...scheduled, id: "other-env", runtimeEnvironment: "production" },
		{ ...scheduled, id: "queued", status: "queued" },
		{ ...scheduled, id: "manual", createdBy: "user:1" },
		{ ...scheduled, id: "test", certification: true },
		{ ...scheduled, id: "old", startedAt: "2026-07-10 12:00:00" },
	);
	await db.insert(tediCallCosts).values(
		[
			{ runId: "paid", estimatedCostUsd: 0 },
			{ runId: "partial", estimatedCostUsd: 0.25 },
			{ runId: "partial", estimatedCostUsd: null },
			{ runId: "paid", estimatedCostUsd: 99, orgId: "org-2" },
			{ runId: "manual", estimatedCostUsd: 99 },
		].map<NewTediCallCost>((call, index) => ({
			id: `call-${index}`,
			orgId: "org-1",
			gatewayLogId: `log-${index}`,
			gatewayId: "gateway",
			snapshotAt: "2026-07-12T00:01:00.000Z",
			model: "model",
			totalTokens: 10,
			costBasis:
				call.estimatedCostUsd === null ? "unknown" : "gateway_reported",
			...call,
		})),
	);
	expect(
		await listScheduledWorkflowUsageBySkill(db, {
			organizationId: "org-1",
			runtimeEnvironment: "development",
			from: "2026-07-11T00:00:00.000Z",
			to: "2026-07-13T00:00:00.000Z",
			limit: 10,
		}),
	).toEqual([
		{
			skillId: "skill-1",
			runs: 3,
			pricedRuns: 1,
			unpricedRuns: 1,
			runsWithoutReceipts: 1,
			tokens: 30,
			knownSubtotalUsd: 0.25,
		},
		{
			skillId: "skill-2",
			runs: 1,
			pricedRuns: 0,
			unpricedRuns: 0,
			runsWithoutReceipts: 1,
			tokens: 0,
			knownSubtotalUsd: null,
		},
	]);
});

describe("skill run history", () => {
	it("pages read-only capture inventory without selecting private run inputs", async () => {
		const { db, insert } = await fixture();
		await insert(
			{
				id: "candidate-a",
				status: "completed",
				params: { secret: "private input" },
				capabilityManifest: { secret: "private capability" },
			},
			{ id: "candidate-b", status: "completed" },
		);
		const page = (offset: number) =>
			listSkillRunsForSkill(db, "org-1", "skill-1", "development", {
				limit: 1,
				offset,
				metadataOnly: true,
			});
		expect(ids(await page(0))).toEqual(["candidate-b"]);
		expect(await page(1)).toMatchObject([
			{ id: "candidate-a", params: null, capabilityManifest: null },
		]);
	});

	it("does not treat legacy result statuses as durable business outcomes", async () => {
		const { db, insert } = await fixture();
		await insert(
			{
				id: "legacy-ok",
				status: "completed",
				result: { status: "ok", workItemId: 42 },
			},
			{
				id: "legacy-numeric",
				status: "completed",
				result: { status: 200, workItemId: "work-item-2" },
			},
		);
		expect(
			await listSkillRunsForTedi(db, "org-1", "tedi-1", "development"),
		).toMatchObject([
			{ id: "legacy-ok", outcome: null, workItemId: null },
			{ id: "legacy-numeric", outcome: null, workItemId: "work-item-2" },
		]);
	});

	it("says what started each run and filters the log by starter, revision and age", async () => {
		const { db, insert } = await fixture();
		await insert(
			{
				id: "scheduled",
				status: "failed",
				error: `Error: tool timed out\n${"at step ".repeat(100)}`,
				startedAt: "2026-07-12T06:00:00.000Z",
				createdBy: "schedule",
			},
			{
				id: "manual",
				status: "completed",
				skillRevision: 2,
				// The space-separated timestamp shape: later than the ISO cut-off below, and
				// sorted as text below the ISO run of the same day.
				startedAt: "2026-07-12 09:00:00",
				createdBy: "user:person-1",
			},
			{
				id: "agent",
				status: "completed",
				result: { backgroundOutcome: { summary: "No change" } },
				startedAt: "2026-07-11T09:00:00.000Z",
				createdBy: "tedi:tedi-1",
			},
			{
				id: "test",
				status: "completed",
				result: { message: "ok", summary: 7 },
				startedAt: "2026-07-10T09:00:00.000Z",
				createdBy: "user:person-1",
				certification: true,
			},
			{ id: "unrecorded", startedAt: "2026-07-09T09:00:00.000Z" },
		);

		const list = (options?: Parameters<typeof listSkillRunsForSkill>[4]) =>
			listSkillRunsForSkill(db, "org-1", "skill-1", "development", options);
		const all = await list();
		const byId = Object.fromEntries(all.map((run) => [run.id, run]));
		expect(all.map((run) => [run.id, run.trigger])).toEqual([
			["scheduled", "scheduled"],
			["manual", "manual"],
			["agent", "agent"],
			["test", "test"],
			["unrecorded", null],
		]);
		expect(byId.scheduled?.errorPreview).toBe(
			`Error: tool timed out\n${"at step ".repeat(100)}`.slice(0, 400),
		);
		expect(byId.agent?.resultSummary).toBe("No change");
		expect(byId.test?.resultSummary).toBe("ok");
		expect(byId.test?.testPassed).toBe(false);
		expect(byId.scheduled?.testPassed).toBeNull();

		for (const trigger of ["test", "manual", "scheduled", "agent"] as const)
			expect(ids(await list({ trigger }))).toEqual([trigger]);
		expect(ids(await list({ skillRevision: 2 }))).toEqual(["manual"]);
		expect(
			ids(await list({ startedAfter: "2026-07-12T00:00:00.000Z" })),
		).toEqual(["scheduled", "manual"]);
	});

	it("scopes each history read and bounds the org-wide fleet view", async () => {
		const { db, insert, read } = await fixture();
		await insert(
			{ id: "dev-a", status: "completed" },
			{
				id: "dev-b",
				skillId: "skill-2",
				tediId: "tedi-2",
				status: "failed",
				startedAt: "2026-07-12T00:00:01.000Z",
			},
			{ id: "staging", runtimeEnvironment: "staging", status: "failed" },
			{ id: "production", runtimeEnvironment: "production" },
			{ id: "other-org", organizationId: "org-2" },
		);

		expect(await read("dev-a", "staging")).toBeUndefined();
		const fleet = (options?: Parameters<typeof listSkillRunsForOrg>[3]) =>
			listSkillRunsForOrg(db, "org-1", "development", options);
		const surfaces = await Promise.all([
			fleet(),
			listSkillRunsForTedi(db, "org-1", "tedi-1", "development"),
			listSkillRunsForSkill(db, "org-1", "skill-1", "staging"),
			listSkillRunSnapshotsForSkill(db, "org-1", "skill-1", "production"),
		]);
		expect(surfaces.map(ids)).toEqual([
			["dev-b", "dev-a"],
			["dev-a"],
			["staging"],
			["production"],
		]);
		expect(
			ids(
				await listSkillRunsByIds(
					db,
					"org-1",
					["dev-a", "staging", "other-org"],
					"development",
				),
			),
		).toEqual(["dev-a"]);
		expect(ids(await fleet({ status: "failed" }))).toEqual(["dev-b"]);
		expect(ids(await fleet({ limit: -10 }))).toEqual(["dev-b"]);
		await insert(
			...Array.from({ length: 200 }, (_, index) => ({ id: `bulk-${index}` })),
		);
		expect(await fleet({ limit: 1_000 })).toHaveLength(200);
	});

	it("filters run history by an exact skill tag", async () => {
		const { db, insert, insertSkill } = await fixture();
		await insertSkill("flow-skill", "active", ["flow-ephemeral", "audit"]);
		await insertSkill("scheduled-skill", "active", [
			"flow-ephemeral-scheduled",
		]);
		await insert(
			{ id: "flow-run", skillId: "flow-skill" },
			{ id: "scheduled-run", skillId: "scheduled-skill" },
		);
		await expect(
			listSkillRunsForTedi(db, "org-1", "tedi-1", "development", {
				skillTag: "flow-ephemeral",
			}),
		).resolves.toMatchObject([{ id: "flow-run" }]);
	});

	it("returns one exact latest run per requested tenant skill", async () => {
		const { db, insert } = await fixture();
		const run = (
			id: string,
			skillId: string,
			second: number,
			extra: Partial<RunFixture> = {},
		): RunFixture => ({
			id,
			skillId,
			runtimeEnvironment: "production",
			startedAt: `2026-07-12T00:00:0${second}.000Z`,
			...extra,
		});
		await insert(
			run("skill-1-old", "skill-1", 0),
			run("skill-1-new", "skill-1", 2),
			run("skill-2-only", "skill-2", 1),
			run("skill-2-staging", "skill-2", 3, { runtimeEnvironment: "staging" }),
			run("other-org-latest", "skill-1", 4, { organizationId: "org-2" }),
		);

		const rows = await listLatestSkillRunsForSkills(
			db,
			"org-1",
			["skill-1", "skill-2"],
			"production",
		);
		expect(ids(rows).sort()).toEqual(["skill-1-new", "skill-2-only"]);
	});
});

describe("latest reported skill run", () => {
	const params = {
		organizationId: "org-1",
		skillId: "skill-1",
		runtimeEnvironment: "development" as const,
		skippedResultStatuses: ["off_slot"],
	};

	it("reports the latest eligible completion without returning the full result", async () => {
		const { db, insert } = await fixture();
		await insert(
			{
				id: "carded",
				status: "completed",
				executionEpoch: 1,
				result: {
					status: "carded",
					cards: 4,
					summary: "Made 4 cards",
					big: "x".repeat(2000),
				},
				startedAt: "2026-07-12T11:17:00.000Z",
				completedAt: "2026-07-12T12:00:00.000Z",
			},
			{
				id: "short-run",
				status: "completed",
				startedAt: "2026-07-12T11:30:00.000Z",
			},
			{
				id: "off-slot",
				status: "completed",
				result: { status: "off_slot" },
				startedAt: "2026-07-12T12:17:00.000Z",
			},
			{ id: "running", startedAt: "2026-07-12T13:17:00.000Z" },
			{
				id: "other-skill",
				skillId: "skill-2",
				status: "failed",
				error: "boom",
				startedAt: "2026-07-12T14:17:00.000Z",
			},
		);
		expect(await getLatestReportedSkillRun(db, params)).toEqual({
			id: "carded",
			executionEpoch: 1,
			status: "completed",
			startedAt: "2026-07-12T11:17:00.000Z",
			completedAt: "2026-07-12T12:00:00.000Z",
			cards: 4,
			summary: "Made 4 cards",
			error: null,
		});

		const error = "Gmail search_threads failed\nstack";
		await insert({
			id: "failed",
			status: "failed",
			error,
			startedAt: "2026-07-12T15:17:00.000Z",
		});
		expect(await getLatestReportedSkillRun(db, params)).toMatchObject({
			id: "failed",
			status: "failed",
			cards: null,
			summary: null,
			error,
		});
		expect(
			await getLatestReportedSkillRun(db, {
				...params,
				runtimeEnvironment: "staging",
			}),
		).toBeUndefined();
	});
});

describe("skill workflow retry candidates", () => {
	it("excludes archived skills and failures superseded by a newer successful revision", async () => {
		const { db, insert, insertSkill } = await fixture();
		await insertSkill("current-skill");
		await insertSkill("archived-skill", "archived");
		const daily = { skillSlug: "daily-loop", skillRevision: 2 };
		await insert(
			{ id: "current-failure", skillId: "current-skill", status: "failed" },
			{
				id: "superseded-failure",
				skillId: "current-skill",
				status: "failed",
				...daily,
				startedAt: "2026-07-12T00:01:00.000Z",
			},
			{
				id: "newer-success",
				skillId: "current-skill",
				status: "completed",
				...daily,
				startedAt: "2026-07-12T00:02:00.000Z",
			},
			{
				id: "archived-failure",
				skillId: "archived-skill",
				status: "failed",
				startedAt: "2026-07-12T00:03:00.000Z",
			},
		);
		const rows = await listSkillWorkflowRetryCandidateRuns(
			db,
			"org-1",
			"development",
			50,
		);
		expect(ids(rows)).toEqual(["current-failure"]);
	});
});

describe("skill run terminal writes", () => {
	it("fences cost writes and revocation by state, environment, and epoch", async () => {
		const { insert, read, retire, setCost } = await fixture();
		const ended = { executionEpoch: 2, status: "completed" } as const;
		await insert(
			{ id: "terminal", ...ended },
			{ id: "active", ...ended, status: "running" },
			{
				id: "restarting",
				...ended,
				restartRequestedAt: "2026-07-12T00:00:02.000Z",
			},
			{
				id: "retired",
				...ended,
				workflowRetiredAt: "2026-07-12T00:00:03.000Z",
			},
			{
				id: "revoked",
				...ended,
				error: "REVOKED: invalid evidence",
				workflowRetiredAt: "2026-07-12T00:00:04.000Z",
			},
			{
				id: "admission",
				...ended,
				status: "failed",
				error: "WORKFLOW_ADMISSION_PENDING: create result unknown",
			},
		);

		for (const [id, epoch, environment] of [
			["terminal", 2, "staging"],
			["terminal", 1, "development"],
			["active", 2, "development"],
			["restarting", 2, "development"],
			["revoked", 2, "development"],
		] as const) {
			expect(await setCost(id, epoch, environment), id).toBe(false);
			expect(await retire(id, epoch, "cleanup", environment), id).toBe(false);
		}
		expect(await retire("admission", 2)).toBe(false);
		expect(await setCost("retired")).toBe(false);
		expect(await setCost("terminal")).toBe(true);
		expect(
			await setCost("terminal", 2, "development", { ...summary, retries: 99 }),
		).toBe(false);
		expect((await read("terminal"))?.costSummary).toEqual(summary);
	});

	it("treats a REVOKED_TOKEN failure as ordinary terminal failure", async () => {
		const { insert, retire, setCost } = await fixture();
		await insert({
			id: "marker-collision",
			executionEpoch: 2,
			status: "failed",
			error: "REVOKED_TOKEN_REFRESH_FAILED",
		});
		expect(await setCost("marker-collision")).toBe(true);
		expect(await retire("marker-collision", 2, "operator cleanup")).toBe(true);
	});

	it("clears a terminal run's output and keeps an earlier operator-abort retirement time", async () => {
		const { insert, read, retire } = await fixture();
		const retiredAt = "2026-07-12T00:00:03.000Z";
		await insert(
			{
				id: "terminal",
				executionEpoch: 3,
				status: "completed",
				result: { secret: "must disappear" },
				costSummary: summary,
			},
			{
				id: "operator-aborted",
				executionEpoch: 4,
				workflowRetiredAt: retiredAt,
				status: "canceled",
				result: { stale: true },
				costSummary: summary,
			},
		);
		expect(await retire("terminal", 3, "invalid evidence")).toBe(true);
		expect(await read("terminal")).toMatchObject({
			status: "completed",
			result: null,
			error: "REVOKED: invalid evidence",
			costSummary: null,
			workflowRetiredAt: expect.any(String),
		});
		expect(await retire("operator-aborted", 4)).toBe(true);
		expect(await read("operator-aborted")).toMatchObject({
			workflowRetiredAt: retiredAt,
			result: null,
			costSummary: null,
			error: "REVOKED",
		});
	});
});

it("preserves an admitted personal source envelope through canonical Postgres query reads", async () => {
	const { db, engine, insertSkill, read } = await fixture();
	const id = "10000000-0000-4000-8000-000000000001";
	await engine.query(
		"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1, 'org-1', 'Worker', 'worker')",
		[id],
	);
	await insertSkill(id);
	const envelope = {
		version: 1 as const,
		sources: [
			{
				workspaceResourceId: id,
				workspaceId: id,
				providerId: "google",
				resourceType: "calendar",
				providerResourceId: "calendar-a",
				connectionScope: "user" as const,
				personalOwnerUserId: "owner",
				connectionInstanceId: id,
				delegationId: id,
				requiredScopes: ["read"],
				operations: ["read"],
				toolIds: ["list_events"],
			},
		],
	};
	await db.insert(skillRuns).values({
		id,
		organizationId: "org-1",
		skillId: id,
		tediId: id,
		workflowInstanceId: id,
		skillRevision: 1,
		runtimeEnvironment: "production",
		params: { _tedixContext: { fake: true } },
		resourceAccessEnvelope: envelope,
	});
	expect((await read(id, "production"))?.resourceAccessEnvelope).toEqual(
		envelope,
	);
	expect(await getSkillRun(db, id, "other-org", "production")).toBeUndefined();
});

it("stores workflow source once per skill/hash and resolves legacy and referenced snapshots", async () => {
	const { db, insert, insertSkill } = await fixture();
	await insertSkill("skill-1");
	const input = {
		skillId: "skill-1",
		tediId: "tedi-1",
		orgId: "org-1",
		skillRevision: 1,
		workflowSource: "export default { run() {} }",
		params: {},
		runtimeEnvironment: "production" as const,
	};
	const pin = (n: number, workflowSource = input.workflowSource) =>
		createPinnedSkillRun(db, {
			...input,
			workflowSource,
			runId: `pinned-${n}`,
			workflowInstanceId: `instance-${n}`,
		});
	const changed = "export default { changed: true }";
	const legacy = "export default {}";
	await pin(1);
	await pin(2);
	await pin(3, changed);
	await insert({
		id: "legacy",
		runtimeEnvironment: "production",
		workflowSource: legacy,
	});
	expect(await db.$count(skillWorkflowSources)).toBe(2);
	expect(
		await db
			.select({ source: skillRuns.workflowSource })
			.from(skillRuns)
			.where(eq(skillRuns.id, "pinned-1")),
	).toEqual([{ source: null }]);
	const snapshots = await listSkillRunSnapshotsForSkill(
		db,
		"org-1",
		"skill-1",
		"production",
	);
	expect(
		Object.fromEntries(
			snapshots.map(({ id, workflowSource }) => [id, workflowSource]),
		),
	).toEqual({
		"pinned-1": input.workflowSource,
		"pinned-2": input.workflowSource,
		"pinned-3": changed,
		legacy,
	});
});

it("never resolves a missing source from a different skill", async () => {
	const { db, insert, insertSkill, read } = await fixture();
	await insertSkill("skill-other");
	await insert({
		id: "missing-source",
		skillId: "skill-target",
		runtimeEnvironment: "production",
		workflowSourceHash: "example-hash",
	});
	await db.insert(skillWorkflowSources).values({
		skillId: "skill-other",
		sha256: "example-hash",
		workflowSource: "private source",
	});
	expect(
		(await read("missing-source", "production"))?.workflowSource,
	).toBeNull();
});

it("refuses the run that would exceed the open-run cap of a skill", async () => {
	const { db, insert, insertSkill, read } = await fixture();
	await insertSkill("watch-skill");
	const since = "2026-07-11T00:00:00.000Z";
	const open = (id: string, extra: Partial<RunFixture> = {}): RunFixture => ({
		id,
		skillId: "watch-skill",
		runtimeEnvironment: "production",
		...extra,
	});
	await insert(
		open("running"),
		open("queued", { status: "queued" }),
		open("done", { status: "completed" }),
		open("other-org", { organizationId: "org-2" }),
		open("stale", { startedAt: "2026-07-01T00:00:00.000Z" }),
		open("retired", { workflowRetiredAt: "2026-07-12T01:00:00.000Z" }),
	);
	const watch = (id: string) =>
		createPinnedSkillRunWithinCap(
			db,
			{
				runId: id,
				workflowInstanceId: `instance-${id}`,
				skillRevision: 1,
				skillId: "watch-skill",
				tediId: "tedi-1",
				orgId: "org-1",
				params: {},
				runtimeEnvironment: "production",
			},
			{ max: 3, since },
		);
	// Pending engine admission keeps the last slot until another run ends.
	await expect(watch("pending")).resolves.toBe(true);
	await expect(watch("refused")).resolves.toBe(false);
	expect(await read("refused", "production")).toBeUndefined();
	await db
		.update(skillRuns)
		.set({ status: "canceled" })
		.where(eq(skillRuns.id, "running"));
	await expect(watch("refused")).resolves.toBe(true);
});
