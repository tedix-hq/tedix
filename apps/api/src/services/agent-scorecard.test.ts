import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { GetAgentScorecardResultSchema } from "@tedix/api-contract/schemas/work-items";
import { createDbClient } from "@tedix/db/client";
import * as pgCore from "@tedix/db/schema-pg/core";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { pgTableDdl } from "@tedix/db/test/pg-schema-ddl";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { kernelRuntimeRuns } from "@tedix/db/schema/cognitive-runtime";
import { skillRuns } from "@tedix/db/schema/cognitive";
import { machineToolCalls } from "@tedix/db/schema/machines";
import { tedis, tediCallCosts } from "@tedix/db/schema/tedis";
import { workInteractions } from "@tedix/db/schema/work-factory";
import { billingUsageCharges } from "@tedix/db/schema/billing";
import { workAgentSessions } from "@tedix/db/schema/work-agent-sessions";
import { workAttempts, workItems } from "@tedix/db/schema/work-items";
import {
	readAgentScorecardActivity,
	readAgentScorecardHistory,
} from "@tedix/db/queries/work-items/agent-scorecard";
import { summarizeAgentHistory } from "./agent-history";
import { summarizeTediScorecard } from "./agent-scorecard";
import { summarizeAgentWeeklyScorecard } from "./agent-weekly-scorecard";

it("compares each tedi across execution sources without double charging or crossing tenant/project boundaries", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			tedis,
			kernelRuntimeRuns,
			skillRuns,
			machineToolCalls,
			tediCallCosts,
			billingUsageCharges,
			workAgentSessions,
			workAttempts,
			workItems,
			workInteractions,
		),
	);
	const db = createDbClient(createD1Facade(sqlite));
	const now = "2026-11-25T12:00:00.000Z";
	const started = "2026-11-25T11:00:00.000Z";
	const finished = "2026-11-25T11:01:00.000Z";
	try {
		await db.insert(tedis).values([
			{
				id: "juniper",
				organizationId: "org",
				name: "juniper",
				displayName: "Juniper",
				slug: "juniper",
				scope: "organization",
			},
			{
				id: "cedar",
				organizationId: "org",
				name: "Cedar",
				slug: "cedar",
				scope: "organization",
			},
			{
				id: "foreign",
				organizationId: "other",
				name: "Foreign",
				slug: "foreign",
				scope: "organization",
			},
		]);
		await db.insert(workItems).values({
			id: "work",
			orgId: "org",
			title: "Shared work",
			projectId: "project",
			createdAt: started,
		});
		await db.insert(kernelRuntimeRuns).values([
			{
				id: "home",
				organizationId: "org",
				conversationId: "conversation",
				delegatedTediId: "juniper",
				childRunId: "child",
				status: "completed",
				startedAt: started,
				completedAt: finished,
				createdAt: started,
				updatedAt: finished,
				metadata: { workItemId: "work" },
			},
			{
				id: "foreign-home",
				organizationId: "other",
				conversationId: "conversation",
				delegatedTediId: "juniper",
				status: "failed",
				createdAt: started,
				updatedAt: started,
			},
		]);
		await db.insert(skillRuns).values({
			id: "code",
			organizationId: "org",
			skillId: "skill",
			tediId: "juniper",
			workflowInstanceId: "wf",
			runtimeEnvironment: "production",
			status: "failed",
			startedAt: started,
			completedAt: finished,
			workItemId: "work",
		});
		await db.insert(machineToolCalls).values({
			id: "machine",
			orgId: "org",
			machineName: "fixture",
			tool: "read_file",
			input: "{}",
			requestedByType: "tedi",
			requestedById: "juniper",
			status: "done",
			createdAt: started,
			finishedAt: finished,
			expiresAt: now,
		});
		await db.insert(tediCallCosts).values({
			id: "call",
			tediId: "juniper",
			orgId: "org",
			gatewayLogId: "gateway",
			gatewayId: "fixture",
			model: "fixture",
			snapshotAt: started,
			inputTokens: 80,
			outputTokens: 20,
			totalTokens: 100,
			estimatedCostUsd: 0.1,
			workItemId: "work",
			costBasis: "gateway_reported",
		});
		await db.insert(billingUsageCharges).values({
			id: "charge",
			organizationId: "org",
			tediId: "juniper",
			usagePeriodId: "period",
			gatewayLogId: "gateway",
			provider: "fixture",
			model: "fixture",
			source: "runtime",
			inputTokens: 80,
			outputTokens: 20,
			providerCostMicros: 100000,
			occurredAt: started,
			metadata: { workItemId: "work" },
		});
		const params = {
			orgId: "org",
			viewerUserId: "viewer",
			since: "2026-11-24T12:00:00.000Z",
			now,
		};
		const summary = summarizeTediScorecard(
			await readAgentScorecardActivity(db, params),
			Date.parse(now),
		);
		expect(summary.sort((a, b) => b.started - a.started)).toEqual([
			{
				id: "juniper",
				runner: "Juniper",
				started: 3,
				done: 2,
				failed: 1,
				durationMs: 180000,
				costUsd: 0.1,
				tokens: 100,
			},
			{
				id: "cedar",
				runner: "Cedar",
				started: 0,
				done: 0,
				failed: 0,
				durationMs: 0,
				costUsd: null,
				tokens: null,
			},
		]);
		const scoped = summarizeTediScorecard(
			await readAgentScorecardActivity(db, { ...params, projectId: "project" }),
			Date.parse(now),
		);
		expect(scoped.find((row) => row.id === "juniper")).toMatchObject({
			started: 2,
			done: 1,
			failed: 1,
			costUsd: 0.1,
			tokens: 100,
		});
		expect(
			(
				await readAgentScorecardActivity(db, {
					...params,
					projectId: "unrelated",
				})
			).homeRuns,
		).toEqual([]);
	} finally {
		sqlite.close();
	}
});

it("decodes Postgres numeric/bigint ledger charges, preserves null cost, and validates GetAgentScorecardResultSchema", async () => {
	const fixture = await createPGliteFacade();
	const now = "2026-11-25T12:00:00.000Z";
	const nowMs = Date.parse(now);
	const started = "2026-11-25T11:00:00.000Z";
	const finished = "2026-11-25T11:05:00.000Z";
	const sha = "a".repeat(40);
	try {
		for (const table of [
			pgCore.tedis,
			pgCore.kernelRuntimeRuns,
			pgCore.skillRuns,
			pgCore.machineToolCalls,
			pgCore.tediCallCosts,
			pgCore.billingUsageCharges,
			pgCore.workAgentSessions,
			pgCore.workItems,
			pgCore.workAttempts,
			pgCore.workInteractions,
		]) {
			const createSql = pgTableDdl(table)[0]!.replace(
				/,?CONSTRAINT "[^"]+" FOREIGN KEY \([^)]+\) REFERENCES (?:"[^"]+"\.)?"[^"]+" \([^)]+\) ON UPDATE [a-z ]+ ON DELETE [a-z ]+/g,
				"",
			);
			await fixture.engine.exec(createSql);
		}
		await fixture.engine.exec(
			`ALTER TABLE "billing_usage_charges" ALTER COLUMN "provider_cost_micros" DROP NOT NULL`,
		);
		await fixture.db.run(
			sql`INSERT INTO tedis (id, organization_id, name, display_name, slug, scope) VALUES
				('juniper', 'org', 'juniper', 'Juniper', 'juniper', 'organization'),
				('cedar', 'org', 'cedar', 'Cedar', 'cedar', 'organization')`,
		);
		await fixture.db.run(
			sql`INSERT INTO work_items (id, org_id, title, project_id, risk_level, metadata, created_at) VALUES
				('work-1', 'org', 'Postgres work', 'project', 'medium', '{"size":"small","tags":"scalar-tag"}'::jsonb, ${started})`,
		);
		await fixture.db.run(
			sql`INSERT INTO billing_usage_charges (id, organization_id, tedi_id, usage_period_id, gateway_log_id, provider, model, source, input_tokens, output_tokens, provider_cost_micros, occurred_at, metadata) VALUES
				('charge-priced', 'org', 'juniper', 'period', 'gw-1', 'fixture', 'fixture', 'operator', 80, 20, 4200, ${started}, '{"workItemId":"work-1"}'::jsonb),
				('charge-null', 'org', 'cedar', 'period', 'gw-2', 'fixture', 'fixture', 'operator', 30, 20, NULL, ${started}, '{"workItemId":"work-1"}'::jsonb)`,
		);
		await fixture.db.run(
			sql`INSERT INTO work_attempts (id, org_id, work_item_id, executor_type, executor_id, external_session_key, attempt_number, started_at, heartbeat_at, finished_at, outcome, runtime_state, metadata) VALUES
				('attempt-1', 'org', 'work-1', 'external_agent', 'agent', 'codex:s1', 1, ${started}, ${started}, ${finished}, 'succeeded', 'finished', ${JSON.stringify({ settlement: { mode: "commit", commitShas: [sha] } })}::jsonb),
				('attempt-legacy', 'org', 'work-1', 'external_agent', 'agent', 'codex:s2', 2, ${started}, ${started}, ${finished}, 'legacy_unknown_outcome', 'finished', '{}'::jsonb)`,
		);
		await fixture.db.run(
			sql`INSERT INTO work_agent_sessions (id, organization_id, user_id, harness, session_key, work_item_id, state, state_since, last_event_at, telemetry) VALUES
				('sess-1', 'org', 'viewer', 'codex', 's1', 'work-1', 'done', ${started}, ${finished}, ${JSON.stringify({ startedAt: started, model: "gpt-5", usage: { input: 120, output: 30 }, estimatedCostUsd: 0.015 })}::jsonb)`,
		);
		const activity = await readAgentScorecardActivity(fixture.db, {
			orgId: "org",
			since: "2026-11-24T12:00:00.000Z",
			now,
		});
		const facts = await readAgentScorecardHistory(fixture.db, {
			orgId: "org",
			since: "2026-10-26T12:00:00.000Z",
			now,
		});
		const parsed = GetAgentScorecardResultSchema.parse({
			tedis: summarizeTediScorecard(activity, nowMs),
			history: summarizeAgentHistory(facts, nowMs),
			weekly: summarizeAgentWeeklyScorecard(facts, nowMs),
			localMetrics: activity.localMetrics.map((metric) => ({
				attemptId: metric.attemptId,
				telemetryStartedAt:
					typeof metric.telemetryStartedAt === "string"
						? metric.telemetryStartedAt
						: null,
				inputTokens:
					typeof metric.inputTokens === "number" &&
					Number.isFinite(metric.inputTokens)
						? metric.inputTokens
						: null,
				outputTokens:
					typeof metric.outputTokens === "number" &&
					Number.isFinite(metric.outputTokens)
						? metric.outputTokens
						: null,
				costUsd:
					typeof metric.costUsd === "number" && Number.isFinite(metric.costUsd)
						? metric.costUsd
						: null,
			})),
		});
		expect(parsed.tedis.find((row) => row.id === "juniper")).toMatchObject({
			costUsd: 0.0042,
			tokens: 100,
		});
		expect(parsed.tedis.find((row) => row.id === "cedar")).toMatchObject({
			costUsd: null,
			tokens: 50,
		});
		expect(parsed.localMetrics).toEqual([
			{
				attemptId: "attempt-1",
				telemetryStartedAt: started,
				inputTokens: 120,
				outputTokens: 30,
				costUsd: 0.015,
			},
		]);
		expect(parsed.history?.windows[0]?.rows).toMatchObject([
			{
				executor: "codex",
				model: null,
				attempts: 1,
				unsettled: 1,
				successRate: null,
			},
			{
				executor: "codex",
				model: "gpt-5",
				attempts: 1,
				succeeded: 1,
				unsettled: 0,
				successRate: 1,
				costPerLandedItemUsd: 0.015,
				tokensPerLandedItem: 150,
			},
		]);
	} finally {
		await fixture.close();
	}
});
