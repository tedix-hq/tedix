import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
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
import type { RetuneChange } from "./routing-retune-change";
import { retuneRuleRoutes } from "./routing-retune-routes";
import type { ToolStats } from "./routing-retune-stats";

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
		CREATE TABLE work_attempts (
			id text PRIMARY KEY, org_id text NOT NULL, work_item_id text NOT NULL,
			outcome text NOT NULL, summary text, metadata jsonb NOT NULL
		);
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
		attempt: { startedAt: string; policyRevision: number };
	}[],
) {
	for (const row of rows) {
		for (let index = 0; index < row.succeeded + row.failed; index++) {
			sequence++;
			const succeeded = index < row.succeeded;
			const outcome = succeeded ? "succeeded" : "failed";
			await engine.query(
				`INSERT INTO work_attempts (id, org_id, work_item_id, outcome, metadata)
				 VALUES ($1, 'org', 'w1', $2, $3)`,
				[
					`a${sequence}`,
					outcome,
					JSON.stringify(
						succeeded ? {} : { failureSource: "agent", usage: {} },
					),
				],
			);
			await engine.query(
				`INSERT INTO work_attempt_outcomes
					(id,org_id,work_item_id,attempt_id,attempt_number,work_kind,risk_level,executor_type,executor_id,tool,model,effort,started_at,finished_at,wall_time_ms,outcome,metadata,decider)
					VALUES ($1,'org','w1',$2,1,'coding','low','tedi','w',$3,'m1','high',$4,$5,3600000,$6,$7,NULL)`,
				[
					`r${sequence}`,
					`a${sequence}`,
					row.tool,
					row.attempt.startedAt,
					row.attempt.startedAt,
					outcome,
					JSON.stringify({
						routing: { policyRevision: row.attempt.policyRevision },
					}),
				],
			);
		}
	}
}

const stats = (
	successRate: number,
	costPerSuccessUsd: number | null,
): ToolStats => ({
	attempts: 100,
	succeeded: Math.round(successRate * 100),
	successRate,
	costPerSuccessUsd,
	timePerSuccessMs: 1000,
});

describe("routing retune", () => {
	const adaptive = { mode: "adaptive", economySuccessFloor: 0.5 } as const;
	const routes = [{ executor: "bedrock" }, { executor: "azure" }];

	it("keeps route order when either route's cost is unknown", () => {
		for (const perTool of [
			new Map([
				["bedrock", stats(0.5, 1)],
				["azure", stats(0.51, null)],
			]),
			new Map([
				["bedrock", stats(0.5, null)],
				["azure", stats(0.51, 0.5)],
			]),
		]) {
			const changes: RetuneChange[] = [];
			expect(
				retuneRuleRoutes("general", routes, perTool, adaptive, changes),
			).toEqual(routes);
			expect(changes).toEqual([]);
		}
	});

	it("records measured figures when a cheaper route moves ahead", () => {
		const changes: RetuneChange[] = [];
		const next = retuneRuleRoutes(
			"general",
			routes,
			new Map([
				["bedrock", stats(0.5, 1)],
				["azure", stats(0.51, 0.5)],
			]),
			adaptive,
			changes,
		);
		expect(next.map((route) => route.executor)).toEqual(["azure", "bedrock"]);
		expect(changes[0]!.reason).toContain(
			"azure 51% success over 100 attempts, $0.50 per success vs bedrock 50% success over 100 attempts, $1.00 per success",
		);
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
