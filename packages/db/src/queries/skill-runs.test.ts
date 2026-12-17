import { DatabaseSync } from "node:sqlite";
import type { SkillRunCostSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { billingProviderCostEvidenceVersions } from "../schema/billing-provider-costs";
import { type NewTediCallCost, tediCallCosts } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	createPinnedSkillRun,
	createPinnedSkillRunWithinCap,
	createSkillRun,
} from "./skill-runs/create";
import {
	getLatestReportedSkillRun,
	getSkillRun,
	listSkillRunSnapshotsForSkill,
	listScheduledWorkflowUsageBySkill,
} from "./skill-runs/reports";
import {
	listLatestSkillRunsForSkills,
	listSkillRunsForOrg,
	listSkillRunsForSkill,
	listSkillRunsForTedi,
	listSkillWorkflowRetryCandidateRuns,
} from "./skill-runs/list";
import {
	retireSkillRunForRevocation,
	setSkillRunCostSummary,
} from "./skill-runs/lifecycle";

type Environment = "development" | "staging" | "production";

interface RunFixture {
	id: string;
	organizationId?: string;
	skillId?: string;
	tediId?: string;
	executionEpoch?: number;
	restartRequestedAt?: string | null;
	workflowRetiredAt?: string | null;
	runtimeEnvironment?: Environment;
	status?: string;
	result?: string | null;
	error?: string | null;
	costSummary?: SkillRunCostSummary | null;
	skillRevision?: number | null;
	skillSlug?: string | null;
	startedAt?: string;
	completedAt?: string | null;
	createdBy?: string | null;
	certification?: number;
}

const SCHEMA = `
	CREATE TABLE skill_entries (
		id TEXT PRIMARY KEY NOT NULL, organization_id TEXT NOT NULL, tags TEXT,
		lifecycle_state TEXT NOT NULL DEFAULT 'draft'
	);
	CREATE TABLE skill_workflow_sources (skill_id TEXT NOT NULL, sha256 TEXT NOT NULL, workflow_source TEXT NOT NULL, PRIMARY KEY (skill_id, sha256));
	CREATE TABLE skill_runs (
		id TEXT PRIMARY KEY NOT NULL, organization_id TEXT NOT NULL,
		skill_id TEXT NOT NULL, tedi_id TEXT NOT NULL,
		workflow_instance_id TEXT NOT NULL UNIQUE,
		execution_epoch INTEGER NOT NULL DEFAULT 0, restart_requested_at TEXT,
		restart_command_id TEXT, workflow_retired_at TEXT,
		runtime_environment TEXT NOT NULL, last_reconciled_at TEXT,
		status TEXT NOT NULL DEFAULT 'queued', params TEXT, result TEXT, error TEXT,
		capability_manifest TEXT, resource_access_envelope TEXT, cost_summary TEXT,
		workflow_source TEXT, workflow_source_hash TEXT, skill_doc TEXT,
		skill_revision INTEGER, skill_slug TEXT,
		started_at TEXT DEFAULT CURRENT_TIMESTAMP, completed_at TEXT, paused_at TEXT,
		created_by TEXT, certification INTEGER DEFAULT 0, work_item_id TEXT,
		origin_tedi_run_id TEXT, sensitive_data_latch TEXT
	);
`;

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

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	const db = createDbClient(createD1Facade(sqlite));
	const insertSkill = (
		id: string,
		lifecycleState = "active",
		tags: string[] = [],
	) => {
		sqlite
			.prepare(
				"INSERT INTO skill_entries (id, organization_id, tags, lifecycle_state) VALUES (?, 'org-1', ?, ?)",
			)
			.run(id, JSON.stringify(tags), lifecycleState);
	};
	const insertStatement = sqlite.prepare(`
		INSERT INTO skill_runs (
			id, organization_id, skill_id, tedi_id, workflow_instance_id,
			execution_epoch, restart_requested_at, workflow_retired_at,
			runtime_environment, status, result, error, cost_summary,
			workflow_source, skill_doc, skill_revision, skill_slug, started_at,
			completed_at, created_by, certification
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const insert = (...rows: RunFixture[]) => {
		for (const row of rows)
			insertStatement.run(
				row.id,
				row.organizationId ?? "org-1",
				row.skillId ?? "skill-1",
				row.tediId ?? "tedi-1",
				`workflow-${row.id}`,
				row.executionEpoch ?? 0,
				row.restartRequestedAt ?? null,
				row.workflowRetiredAt ?? null,
				row.runtimeEnvironment ?? "development",
				row.status ?? "running",
				row.result ?? null,
				row.error ?? null,
				row.costSummary ? JSON.stringify(row.costSummary) : null,
				"export default {}",
				"# Fixture skill",
				row.skillRevision ?? 1,
				row.skillSlug ?? "skill-one",
				row.startedAt ?? "2026-07-12T00:00:00.000Z",
				row.completedAt ?? null,
				row.createdBy ?? null,
				row.certification ?? 0,
			);
	};
	const get = (query: string, id: string) => sqlite.prepare(query).get(id);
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
	return { db, get, insert, insertSkill, retire, setCost, sqlite };
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

it("groups scheduled receipt coverage and spend by skill without cross-tenant or non-scheduled usage", async () => {
	const { db, insert, sqlite } = fixture();
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(schemaDdl(tediCallCosts, billingProviderCostEvidenceVersions));
	const scheduled = { createdBy: "schedule", status: "completed" };
	insert(
		{ ...scheduled, id: "paid" },
		{ ...scheduled, id: "partial", status: "failed", executionEpoch: 2 },
		{ ...scheduled, id: "no-receipt" },
		{ ...scheduled, id: "other-skill", skillId: "skill-2" },
		{ ...scheduled, id: "other-org", organizationId: "org-2" },
		{ ...scheduled, id: "other-env", runtimeEnvironment: "production" },
		{ ...scheduled, id: "queued", status: "queued" },
		{ ...scheduled, id: "manual", createdBy: "user:1" },
		{ ...scheduled, id: "test", certification: 1 },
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

describe("skill run environment fencing", () => {
	it("pages read-only capture inventory without selecting private run inputs", async () => {
		const { db, insert, sqlite } = fixture();
		insert(
			{ id: "candidate-a", status: "completed" },
			{ id: "candidate-b", status: "completed" },
		);
		const secret = '{"secret":"private"}';
		sqlite
			.prepare(
				"UPDATE skill_runs SET params = ?, capability_manifest = ? WHERE id = ?",
			)
			.run(secret, secret, "candidate-a");
		const page = (offset: number) =>
			listSkillRunsForSkill(db, "org-1", "skill-1", "development", {
				limit: 1,
				offset,
				metadataOnly: true,
			});
		const [first, second] = [await page(0), await page(1)];
		expect(first).toHaveLength(1);
		expect(second).toHaveLength(1);
		expect(first[0]?.id).not.toBe(second[0]?.id);
		for (const run of [...first, ...second])
			expect(run).toMatchObject({ params: null, capabilityManifest: null });
	});

	it("projects durable business outcomes into compact run summaries", async () => {
		const { db, insert } = fixture();
		const done = (id: string, result: object): RunFixture => ({
			id,
			runtimeEnvironment: "production",
			status: "completed",
			result: JSON.stringify(result),
		});
		insert(
			done("delivered", { status: "delivered", workItemId: "work-item-1" }),
			done("legacy-ok", { status: "ok", workItemId: 42 }),
			done("legacy-numeric", { status: 200, workItemId: "work-item-2" }),
		);
		const runs = await listSkillRunsForTedi(
			db,
			"org-1",
			"tedi-1",
			"production",
		);
		expect(
			Object.fromEntries(
				runs.map((run) => [run.id, [run.outcome, run.workItemId]]),
			),
		).toEqual({
			delivered: ["delivered", "work-item-1"],
			"legacy-ok": [null, null],
			"legacy-numeric": [null, "work-item-2"],
		});
	});

	it("says what started each run and filters the log by starter, revision and age", async () => {
		const { db, insert } = fixture();
		insert(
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
				result: JSON.stringify({ summary: "31 threads queued" }),
				skillRevision: 2,
				// D1's own timestamp shape: later than the ISO cut-off below, and
				// sorted as text below the ISO run of the same day.
				startedAt: "2026-07-12 09:00:00",
				createdBy: "user:person-1",
			},
			{
				id: "agent",
				status: "completed",
				result: JSON.stringify({ backgroundOutcome: { summary: "No change" } }),
				startedAt: "2026-07-11T09:00:00.000Z",
				createdBy: "tedi:tedi-1",
			},
			{
				id: "test",
				status: "completed",
				result: JSON.stringify({ message: "ok", summary: 7 }),
				startedAt: "2026-07-10T09:00:00.000Z",
				createdBy: "user:person-1",
				certification: 1,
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
		expect(byId.scheduled?.errorPreview).toHaveLength(400);
		expect(byId.scheduled?.errorPreview).toMatch(/^Error: tool timed out/);
		expect(byId.manual).toMatchObject({
			resultSummary: "31 threads queued",
			errorPreview: null,
		});
		expect(byId.agent?.resultSummary).toBe("No change");
		expect(byId.test?.resultSummary).toBe("ok");
		expect(byId.unrecorded?.resultSummary).toBeNull();

		for (const trigger of ["test", "manual", "scheduled", "agent"] as const)
			expect(ids(await list({ trigger }))).toEqual([trigger]);
		expect(ids(await list({ skillRevision: 2 }))).toEqual(["manual"]);
		expect(
			ids(await list({ startedAfter: "2026-07-12T00:00:00.000Z" })),
		).toEqual(["scheduled", "manual"]);
		expect(
			ids(
				await list({
					startedAfter: "2026-07-10T00:00:00.000Z",
					status: "completed",
					trigger: "agent",
				}),
			),
		).toEqual(["agent"]);
	});

	it("keeps every read surface inside its workflow runtime environment", async () => {
		const { db, insert } = fixture();
		insert(
			{ id: "dev-a" },
			{
				id: "dev-b",
				skillId: "skill-2",
				tediId: "tedi-2",
				startedAt: "2026-07-12T00:00:01.000Z",
			},
			{ id: "staging", runtimeEnvironment: "staging" },
			{ id: "production", runtimeEnvironment: "production" },
			{ id: "other-org", organizationId: "org-2" },
		);

		expect(
			await getSkillRun(db, "dev-a", "org-1", "development"),
		).toMatchObject({ id: "dev-a", runtimeEnvironment: "development" });
		expect(await getSkillRun(db, "dev-a", "org-1", "staging")).toBeUndefined();
		const surfaces = await Promise.all([
			listSkillRunsForOrg(db, "org-1", "development"),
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
	});

	it("filters run history by an exact skill tag", async () => {
		const { db, insert, insertSkill } = fixture();
		insertSkill("flow-skill", "active", ["flow-ephemeral", "audit"]);
		insertSkill("scheduled-skill", "active", ["scheduled"]);
		insert(
			{ id: "flow-run", skillId: "flow-skill" },
			{
				id: "scheduled-run",
				skillId: "scheduled-skill",
				startedAt: "2026-07-12T00:00:01.000Z",
			},
		);
		const options = { skillTag: "flow-ephemeral" };
		await expect(
			listSkillRunsForTedi(db, "org-1", "tedi-1", "development", options),
		).resolves.toMatchObject([{ id: "flow-run" }]);
		await expect(
			listSkillRunsForOrg(db, "org-1", "development", options),
		).resolves.toMatchObject([{ id: "flow-run" }]);
	});

	it("returns one exact latest run per requested tenant skill", async () => {
		const { db, insert } = fixture();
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
		insert(
			run("skill-1-old", "skill-1", 0),
			run("skill-1-new", "skill-1", 2, { skillRevision: 2 }),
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
		expect(rows.find((row) => row.id === "skill-1-new")).toMatchObject({
			skillRevision: 2,
			runtimeEnvironment: "production",
		});
	});
});

describe("latest reported skill run", () => {
	const params = {
		organizationId: "org-1",
		skillId: "skill-1",
		runtimeEnvironment: "development" as const,
		skippedResultStatuses: ["off_slot"],
	};

	it("reports the last completion even when an earlier-started run finishes later", async () => {
		const { db, insert } = fixture();
		insert(
			{
				id: "short-run",
				status: "completed",
				startedAt: "2026-07-12T12:10:00.000Z",
				completedAt: "2026-07-12T12:11:00.000Z",
			},
			{
				id: "long-run",
				status: "completed",
				executionEpoch: 1,
				startedAt: "2026-07-12T12:00:00.000Z",
				completedAt: "2026-07-12T12:20:00.000Z",
			},
		);
		expect(
			await getLatestReportedSkillRun(db, {
				...params,
				skippedResultStatuses: [],
			}),
		).toMatchObject({ id: "long-run", executionEpoch: 1 });
	});

	it("skips skipped-slot and unfinished runs and reads only the bounded report fields", async () => {
		const { db, insert } = fixture();
		insert(
			{
				id: "carded",
				status: "completed",
				result: JSON.stringify({
					status: "carded",
					cards: 4,
					summary: "Made 4 cards",
					big: "x".repeat(2000),
				}),
				startedAt: "2026-07-12T11:17:00.000Z",
			},
			{
				id: "off-slot",
				status: "completed",
				result: JSON.stringify({ status: "off_slot" }),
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
			executionEpoch: 0,
			status: "completed",
			startedAt: "2026-07-12T11:17:00.000Z",
			completedAt: null,
			cards: 4,
			summary: "Made 4 cards",
			error: null,
		});

		const error = "Gmail search_threads failed\nstack";
		insert({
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

describe("org-wide skill run history", () => {
	it("returns a bounded fleet view across skills and tedis with status filtering", async () => {
		const { db, insert } = fixture();
		insert(
			{ id: "skill-a-success", status: "completed", result: "{}" },
			{
				id: "skill-b-failure",
				status: "failed",
				error: "boom",
				skillId: "skill-2",
				skillRevision: 7,
				skillSlug: "skill-two",
				tediId: "tedi-2",
				startedAt: "2026-07-12T00:00:01.000Z",
			},
			{
				id: "wrong-environment",
				runtimeEnvironment: "staging",
				status: "failed",
			},
		);
		const list = (options: Parameters<typeof listSkillRunsForOrg>[3]) =>
			listSkillRunsForOrg(db, "org-1", "development", options);

		const all = await list({ limit: -10 });
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			id: "skill-b-failure",
			skillId: "skill-2",
			tediId: "tedi-2",
			skillRevision: 7,
			skillSlug: "skill-two",
			hasError: 1,
			hasResult: 0,
		});
		expect(ids(await list({ status: "failed", limit: 200 }))).toEqual([
			"skill-b-failure",
		]);

		for (let index = 0; index < 205; index++)
			insert({
				id: `bulk-${index}`,
				status: "completed",
				startedAt: `2026-07-11T00:${String(index).padStart(4, "0")}`,
			});
		expect(await list({ limit: 1_000 })).toHaveLength(200);
	});
});

describe("skill workflow retry candidates", () => {
	it("excludes archived skills and failures superseded by a newer successful revision", async () => {
		const { db, insert, insertSkill } = fixture();
		insertSkill("current-skill");
		insertSkill("archived-skill", "archived");
		const daily = { skillSlug: "daily-loop", skillRevision: 2 };
		insert(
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

describe("skill run cost summary compare-and-set", () => {
	it("accepts only a settled terminal run in the matching environment and epoch, once", async () => {
		const { db, insert, setCost } = fixture();
		const ended = { executionEpoch: 2, status: "completed" };
		insert(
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
			{ id: "revoked", ...ended, error: "REVOKED: invalid evidence" },
		);

		expect(await setCost("terminal", 2, "staging")).toBe(false);
		expect(await setCost("terminal", 1)).toBe(false);
		for (const runId of ["active", "restarting", "retired", "revoked"])
			expect(await setCost(runId)).toBe(false);
		expect(await setCost("terminal")).toBe(true);
		expect(
			await setCost("terminal", 2, "development", { ...summary, retries: 99 }),
		).toBe(false);
		expect(
			(await getSkillRun(db, "terminal", "org-1", "development"))?.costSummary,
		).toEqual(summary);
	});
});

describe("skill run revocation retirement compare-and-set", () => {
	it("treats a REVOKED_TOKEN failure as ordinary terminal failure", async () => {
		const { insert, retire, setCost } = fixture();
		insert({
			id: "marker-collision",
			executionEpoch: 2,
			status: "failed",
			error: "REVOKED_TOKEN_REFRESH_FAILED",
		});
		expect(await setCost("marker-collision")).toBe(true);
		expect(await retire("marker-collision", 2, "operator cleanup")).toBe(true);
	});

	it("clears a terminal run's output and keeps an earlier operator-abort retirement time", async () => {
		const { get, insert, retire } = fixture();
		const retiredAt = "2026-07-12T00:00:03.000Z";
		insert(
			{
				id: "terminal",
				executionEpoch: 3,
				status: "completed",
				result: JSON.stringify({ secret: "must disappear" }),
				costSummary: summary,
			},
			{
				id: "operator-aborted",
				executionEpoch: 4,
				workflowRetiredAt: retiredAt,
				status: "canceled",
				result: JSON.stringify({ stale: true }),
				costSummary: summary,
			},
		);
		const query = `SELECT status, result, error, cost_summary,
			workflow_retired_at IS NOT NULL AS retired, workflow_retired_at
			FROM skill_runs WHERE id = ?`;

		expect(await retire("terminal", 3, "invalid evidence")).toBe(true);
		expect(get(query, "terminal")).toMatchObject({
			status: "completed",
			result: null,
			error: "REVOKED: invalid evidence",
			cost_summary: null,
			retired: 1,
		});
		expect(await retire("operator-aborted", 4)).toBe(true);
		expect(get(query, "operator-aborted")).toMatchObject({
			workflow_retired_at: retiredAt,
			result: null,
			cost_summary: null,
			error: "REVOKED",
		});
	});

	it("rejects active, ambiguous, stale-epoch, wrong-environment, and already revoked rows", async () => {
		const { insert, retire } = fixture();
		const ended = { executionEpoch: 2, status: "completed" };
		insert(
			{ id: "active", ...ended, status: "running" },
			{
				id: "restarting",
				...ended,
				restartRequestedAt: "2026-07-12T00:00:02.000Z",
			},
			{
				id: "admission",
				...ended,
				status: "failed",
				error: "WORKFLOW_ADMISSION_PENDING: create result unknown",
			},
			{ id: "revoked", ...ended, error: "REVOKED: already done" },
			{ id: "staging", ...ended, runtimeEnvironment: "staging" },
		);

		for (const [runId, environment, epoch] of [
			["active", "development", 2],
			["restarting", "development", 2],
			["admission", "development", 2],
			["revoked", "development", 2],
			["staging", "development", 2],
			["staging", "staging", 1],
		] as const)
			expect(await retire(runId, epoch, "cleanup", environment)).toBe(false);
	});
});

it("preserves an admitted personal source envelope through canonical D1 query reads", async () => {
	const { db } = fixture();
	const id = "10000000-0000-4000-8000-000000000001";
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
	const created = await createSkillRun(db, {
		id,
		organizationId: "org-1",
		skillId: id,
		tediId: id,
		workflowInstanceId: id,
		runtimeEnvironment: "production",
		params: { _tedixContext: { fake: true } },
		resourceAccessEnvelope: envelope,
	});
	expect(created.resourceAccessEnvelope).toEqual(envelope);
	expect(
		(await getSkillRun(db, id, "org-1", "production"))?.resourceAccessEnvelope,
	).toEqual(envelope);
	expect(await getSkillRun(db, id, "other-org", "production")).toBeUndefined();
});

it("stores workflow source once per skill/hash and resolves legacy and referenced snapshots", async () => {
	const { db, sqlite, insert, insertSkill } = fixture();
	insertSkill("skill-1");
	const input = {
		skillId: "skill-1",
		tediId: "tedi-1",
		orgId: "org-1",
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
	const sourceCount = () =>
		sqlite.prepare("SELECT count(*) AS n FROM skill_workflow_sources").get();
	const source = async (id: string, orgId = "org-1") =>
		(await getSkillRun(db, id, orgId, "production"))?.workflowSource;

	await pin(1);
	await pin(2);
	expect(sourceCount()).toEqual({ n: 1 });
	expect(
		sqlite
			.prepare("SELECT workflow_source FROM skill_runs WHERE id = 'pinned-1'")
			.get(),
	).toEqual({ workflow_source: null });
	expect(await source("pinned-1")).toBe(input.workflowSource);
	expect(await source("pinned-1", "org-other")).toBeUndefined();
	await pin(3, "export default { changed: true }");
	insert({ id: "legacy", runtimeEnvironment: "production" });
	expect(await source("legacy")).toBe("export default {}");
	expect(
		(
			await listSkillRunSnapshotsForSkill(db, "org-1", "skill-1", "production")
		).every((row) => !!row.workflowSource),
	).toBe(true);
	expect(sourceCount()).toEqual({ n: 2 });
});

it("never resolves a missing source from a different skill", async () => {
	const { db, sqlite, insert } = fixture();
	insert({
		id: "missing-source",
		skillId: "skill-target",
		runtimeEnvironment: "production",
	});
	sqlite.exec(
		"UPDATE skill_runs SET workflow_source = NULL, workflow_source_hash = 'example-hash' WHERE id = 'missing-source'",
	);
	sqlite.exec(
		"INSERT INTO skill_workflow_sources VALUES ('skill-other', 'example-hash', 'private source')",
	);
	expect(
		(await getSkillRun(db, "missing-source", "org-1", "production"))
			?.workflowSource,
	).toBeNull();
});

it("refuses the run that would exceed the open-run cap of a skill", async () => {
	const { db, get, sqlite, insert, insertSkill } = fixture();
	insertSkill("watch-skill");
	const since = "2026-07-11T00:00:00.000Z";
	const open = (id: string, extra: Partial<RunFixture> = {}): RunFixture => ({
		id,
		skillId: "watch-skill",
		runtimeEnvironment: "production",
		...extra,
	});
	for (let i = 1; i <= 19; i++)
		insert(open(`open-${i}`, { status: i % 2 ? "running" : "queued" }));
	// Ended, other-org, pre-window and retired runs hold no slot.
	insert(
		open("done", { status: "completed" }),
		open("other-org", { organizationId: "org-2" }),
		open("stale", { startedAt: "2026-07-01T00:00:00.000Z" }),
		open("retired", { workflowRetiredAt: "2026-07-12T01:00:00.000Z" }),
	);
	const watch = (n: number) =>
		createPinnedSkillRunWithinCap(
			db,
			{
				runId: `watch-${n}`,
				workflowInstanceId: `watch-instance-${n}`,
				skillId: "watch-skill",
				tediId: "tedi-1",
				orgId: "org-1",
				params: { workItemId: "item" },
				workflowSource: "export default { run() {} }",
				runtimeEnvironment: "production",
			},
			{ max: 20, since },
		);
	const query = "SELECT status, error, params FROM skill_runs WHERE id = ?";
	// The 20th open run fits; it is still pending engine admission and so
	// keeps its slot. The 21st is refused and leaves no row.
	await expect(watch(20)).resolves.toBe(true);
	await expect(watch(21)).resolves.toBe(false);
	expect(get(query, "watch-21")).toBeUndefined();
	expect(get(query, "watch-20")).toEqual({
		status: "failed",
		error: "WORKFLOW_ADMISSION_PENDING: workflow create not yet observed",
		params: JSON.stringify({ workItemId: "item" }),
	});
	sqlite
		.prepare("UPDATE skill_runs SET status = 'canceled' WHERE id = 'open-1'")
		.run();
	await expect(watch(22)).resolves.toBe(true);
});
