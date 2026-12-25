import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { describe, expect, it } from "vite-plus/test";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import { retuneOrgRouting } from "./routing-retune";
import type { RetuneChange } from "./routing-retune-change";
import { retuneRuleRoutes } from "./routing-retune-routes";
import type { ToolStats } from "./routing-retune-stats";
import type { PostgresTestEngine } from "@tedix/db/test/test-postgres";
import { migratedCoreFixture } from "../../test/core-postgres";

const env = { CORE_STORE: "postgres" };
const NOW = new Date("2026-11-30T04:47:00.000Z");

async function fixture() {
	const store = await migratedCoreFixture();
	await store.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Org', 'org');
		-- Outcome rows here stand alone, without their Work lifecycle.
		SET session_replication_role = replica;
	`);
	return store;
}

let sequence = 0;
async function outcomes(
	engine: PostgresTestEngine,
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
				`INSERT INTO work_attempts (id, org_id, work_item_id, executor_type, executor_id, attempt_number, started_at, heartbeat_at, finished_at, runtime_state, outcome, metadata)
				 VALUES ($1, 'org', 'w1', 'tedi', 'w', $2, $3, $3, $3, 'finished', $4, $5)`,
				[
					`a${sequence}`,
					sequence,
					row.attempt.startedAt,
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
		for (const [headCost, candidateCost] of [
			[1, null],
			[null, 0.5],
		] as const) {
			const perTool = new Map([
				["bedrock", stats(0.5, headCost)],
				["azure", stats(0.51, candidateCost)],
			]);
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
		expect(changes[0]!.reason).toMatch(/azure 51%.*100.*\$0\.50/);
		expect(changes[0]!.reason).toMatch(/bedrock 50%.*100.*\$1\.00/);
	});

	it("rolls back a retune revision that lowered the success rate", async () => {
		const { db, engine } = await fixture();
		const original: OrganizationRunnerPolicy = {
			routing: {
				version: 1,
				nearLimitPercent: 10,
				signalMaxAgeMs: 300_000,
				rules: [
					{
						name: "default",
						tags: [],
						sizes: [],
						risks: [],
						routes: [{ executor: "devin" }, { executor: "codex" }],
					},
				],
				tools: {
					devin: { strengths: "cloud" },
					codex: { strengths: "local" },
				},
			},
			runners: ["devin", "codex"],
		};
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
		expect(counts.rolledBack).toBe(1);
		const [revision] = await listRunnerPolicyRevisions(db, "org", 1);
		expect(revision).toMatchObject({
			revision: 3,
			updatedBy: "routing-retune",
		});
		expect(revision!.reason).toMatch(/^Rolled back\b.*\b2\b/);
		expect(revision!.policy).toEqual(original);
	});
});
