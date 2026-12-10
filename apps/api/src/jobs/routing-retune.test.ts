import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { pgTableDdl } from "@tedix/db/test/pg-schema-ddl";
import {
	routingModeSettings,
	workAttemptOutcomes,
} from "@tedix/db/schema-pg/core";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import { retuneOrgRouting } from "./routing-retune";

const env = { CORE_STORE: "postgres" };
const NOW = new Date("2026-11-30T04:47:00.000Z");

function policy(
	routes: { executor: string }[],
	tools: Record<string, { strengths: string }>,
	runners: string[],
	extra: Partial<OrganizationRunnerPolicy["routing"]> = {},
): OrganizationRunnerPolicy {
	return {
		routing: {
			version: 1,
			nearLimitPercent: 10,
			signalMaxAgeMs: 300_000,
			rules: [{ name: "default", tags: [], sizes: [], risks: [], routes }],
			tools,
			...extra,
		},
		runners: runners as OrganizationRunnerPolicy["runners"],
	};
}

async function fixture() {
	const { db, engine, close } = await createPGliteFacade();
	await engine.exec(`CREATE TABLE organizations (id text PRIMARY KEY);
		CREATE TABLE work_attempts (id text PRIMARY KEY, org_id text NOT NULL, work_item_id text NOT NULL, metadata jsonb NOT NULL);
		CREATE TABLE work_items (org_id text NOT NULL, id text NOT NULL, UNIQUE(org_id,id));
		INSERT INTO organizations VALUES ('org');
		INSERT INTO work_items (org_id, id) VALUES ('org', 'w1');`);
	for (const migration of [
		"20261130122302_runner_policy",
		"20261130220451_runner-policy-reason",
	])
		await engine.exec(
			readFileSync(
				new URL(
					`../../../../packages/db/drizzle-pg/${migration}/migration.sql`,
					import.meta.url,
				),
				"utf8",
			),
		);
	for (const ddl of [
		...pgTableDdl(workAttemptOutcomes),
		...pgTableDdl(routingModeSettings),
	])
		await engine.exec(ddl);
	return { db, engine, close };
}

let sequence = 0;
async function outcomes(
	engine: Awaited<ReturnType<typeof fixture>>["engine"],
	rows: {
		tool: string;
		succeeded: number;
		failed: number;
		decider?: "explore";
		failureOutcome?: "expired";
		failureSource?: "agent" | "runner" | "tedix";
		agentTurnStarted?: boolean;
		attempt?: {
			startedAt?: string;
			policyRevision?: number;
			headroom?: number;
		};
	}[],
) {
	for (const row of rows) {
		const total = row.succeeded + row.failed;
		for (let index = 0; index < total; index++) {
			sequence++;
			const outcome =
				index < row.succeeded ? "succeeded" : (row.failureOutcome ?? "failed");
			const routing: Record<string, number> = {};
			if (row.attempt?.policyRevision !== undefined)
				routing.policyRevision = row.attempt.policyRevision;
			if (row.attempt?.headroom !== undefined)
				routing.headroom = row.attempt.headroom;
			await engine.query(
				`INSERT INTO work_attempts (id, org_id, work_item_id, metadata)
				 VALUES ($1, 'org', 'w1', $2)`,
				[
					`a${sequence}`,
					JSON.stringify(
						outcome === "failed"
							? {
									failureSource: row.failureSource,
									agentTurnStarted: row.agentTurnStarted,
								}
							: {},
					),
				],
			);
			await engine.query(
				`INSERT INTO work_attempt_outcomes
					(id,org_id,work_item_id,attempt_id,attempt_number,work_kind,risk_level,executor_type,executor_id,tool,model,effort,started_at,finished_at,wall_time_ms,outcome,metadata,decider)
					VALUES ($1,'org','w1',$2,1,'coding','low','tedi','w',$3,'m1','high',$4,$5,3600000,$6,$7,$8)`,
				[
					`r${sequence}`,
					`a${sequence}`,
					row.tool,
					row.attempt?.startedAt ?? "2026-11-20T10:00:00.000Z",
					row.attempt?.startedAt ?? "2026-11-20T11:00:00.000Z",
					outcome,
					JSON.stringify({ routing }),
					row.decider ?? null,
				],
			);
		}
	}
}

describe("routing retune", () => {
	it("includes historical exploration outcomes when reordering priors and pruning measured losers", async () => {
		const { db, engine, close } = await fixture();
		try {
			await appendRunnerPolicyRevision(db, {
				organizationId: "org",
				expectedRevision: 0,
				policy: {
					...policy(
						[{ executor: "devin" }, { executor: "codex" }],
						{
							devin: { strengths: "cloud" },
							codex: { strengths: "local" },
							tedi: { strengths: "reviews" },
						},
						["devin", "codex", "tedi"],
					),
					providers: platformRunnerPolicy.providers,
					tedixCredits: "off",
				},
				updatedAt: "2026-11-01T00:00:00.000Z",
				updatedBy: "owner",
			});
			await outcomes(engine, [
				{ tool: "devin", succeeded: 1, failed: 11 },
				{ tool: "codex", succeeded: 8, failed: 2, decider: "explore" },
			]);
			const counts = await retuneOrgRouting(db, env, NOW);
			expect(counts).toMatchObject({ orgs: 1, revised: 1 });
			const [revision] = await listRunnerPolicyRevisions(db, "org", 1);
			expect(revision).toMatchObject({
				revision: 2,
				updatedBy: "routing-retune",
			});
			const next = revision!.policy;
			expect(next.routing.rules[0]!.routes[0]!.executor).toBe("codex");
			expect(Object.keys(next.routing.tools!).sort()).toEqual([
				"codex",
				"tedi",
			]);
			expect(next.runners).toEqual(["devin", "codex", "tedi"]);
			expect(revision!.reason).toContain("rules.default");
			expect(revision!.reason).toContain("removed devin");
			// Owner settings outside routing survive the retune.
			expect(next.providers).toEqual(platformRunnerPolicy.providers);
			expect(next.tedixCredits).toBe("off");
		} finally {
			await close();
		}
	});

	it("writes no revision when nothing measured calls for a change", async () => {
		const { db, close } = await fixture();
		try {
			await appendRunnerPolicyRevision(db, {
				organizationId: "org",
				expectedRevision: 0,
				policy: {
					...policy([{ executor: "codex" }], {}, ["codex"]),
					providers: platformRunnerPolicy.providers,
				},
				updatedAt: "2026-11-01T00:00:00.000Z",
				updatedBy: "owner",
			});
			expect(await retuneOrgRouting(db, env, NOW)).toMatchObject({
				unchanged: 1,
			});
			expect(await listRunnerPolicyRevisions(db, "org", 5)).toHaveLength(1);
		} finally {
			await close();
		}
	});

	it("keeps thread-host after runner crashes and preserves pinned runners", async () => {
		const { db, engine, close } = await fixture();
		try {
			await appendRunnerPolicyRevision(db, {
				organizationId: "org",
				expectedRevision: 0,
				policy: policy(
					[{ executor: "codex" }],
					{},
					["any-local", "thread-host", "codex", "claude-code", "cursor"],
					{
						workModels: [
							{
								workItemId: "00000000-0000-4000-8000-000000000001",
								executor: "claude-code",
								model: "sonnet",
							},
						],
					},
				),
				updatedAt: "2026-11-01T00:00:00.000Z",
				updatedBy: "owner",
			});
			await outcomes(engine, [
				{
					tool: "thread-host",
					succeeded: 1,
					failed: 10,
					failureSource: "runner",
				},
				{
					tool: "thread-host",
					succeeded: 0,
					failed: 1,
					failureSource: "tedix",
				},
				{
					tool: "thread-host",
					succeeded: 0,
					failed: 1,
					agentTurnStarted: false,
				},
				{
					tool: "thread-host",
					succeeded: 0,
					failed: 10,
					failureOutcome: "expired",
				},
				{
					tool: "claude-code",
					succeeded: 0,
					failed: 10,
					failureSource: "agent",
				},
				{ tool: "cursor", succeeded: 0, failed: 10, failureSource: "agent" },
			]);
			const counts = await retuneOrgRouting(db, env, NOW);
			expect(counts).toMatchObject({ revised: 1 });
			const [revision] = await listRunnerPolicyRevisions(db, "org", 1);
			expect(revision!.policy.runners).toEqual([
				"any-local",
				"thread-host",
				"codex",
				"claude-code",
			]);
			expect(revision!.reason).toContain(
				"removed cursor: 0% success over 10 attempts",
			);
		} finally {
			await close();
		}
	});

	it("rolls back a retune revision that lowered the success rate", async () => {
		const { db, engine, close } = await fixture();
		try {
			const original = policy(
				[{ executor: "devin" }, { executor: "codex" }],
				{ devin: { strengths: "cloud" }, codex: { strengths: "local" } },
				["devin", "codex"],
				{ nearLimitPercent: 10 },
			);
			await appendRunnerPolicyRevision(db, {
				organizationId: "org",
				expectedRevision: 0,
				policy: original,
				updatedAt: "2026-11-01T00:00:00.000Z",
				updatedBy: "owner",
			});
			await appendRunnerPolicyRevision(db, {
				organizationId: "org",
				expectedRevision: 1,
				policy: {
					...original,
					routing: { ...original.routing, nearLimitPercent: 15 },
				},
				updatedAt: "2026-11-10T00:00:00.000Z",
				updatedBy: "routing-retune",
				reason: "nearLimitPercent: raised to 15",
			});
			await outcomes(engine, [
				{
					tool: "devin",
					succeeded: 9,
					failed: 1,
					attempt: { startedAt: "2026-11-05T10:00:00.000Z", policyRevision: 1 },
				},
				{
					tool: "devin",
					succeeded: 5,
					failed: 5,
					attempt: { startedAt: "2026-11-15T10:00:00.000Z", policyRevision: 2 },
				},
			]);
			const counts = await retuneOrgRouting(db, env, NOW);
			expect(counts).toMatchObject({ orgs: 1, rolledBack: 1 });
			const [revision] = await listRunnerPolicyRevisions(db, "org", 1);
			expect(revision).toMatchObject({
				revision: 3,
				updatedBy: "routing-retune",
			});
			expect(revision!.reason).toContain("Rolled back revision 2");
			expect(revision!.policy).toEqual(original);
		} finally {
			await close();
		}
	});
});
