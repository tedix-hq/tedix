import { readFileSync } from "node:fs";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { interactionDeckRoute } from "@tedix/api-contract/utils/deck-projection";
import { OWN_KEY_ATTEMPT_GATEWAY_ID } from "@tedix/db/queries/billing/provider-key-spend";
import { appendRunnerPolicyRevision } from "@tedix/db/queries/runner-policy";
import {
	organizationMembers,
	organizations,
	projects,
	providerExecutionAttempts,
	tediCallCosts,
	workInteractions,
} from "@tedix/db/schema-pg/core";
import { pgTableDdl } from "@tedix/db/test/pg-schema-ddl";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { expect, it } from "vite-plus/test";
import { relaySpendLimitProblem } from "../services/attempt-gateway-relay";
import { deliverProviderSpendNotices } from "./provider-spend-notices";
import {
	getWorkInteraction,
	PROVIDER_SPEND_NOTICE_SCHEMA,
} from "@tedix/db/queries/work-items/interactions";

async function setupSpendNotices() {
	const { db, engine, close } = await createPGliteFacade();
	const now = new Date("2026-12-12T10:00:00Z");
	const providerId = "key/openai-example";
	const provider: RunnerProvider = {
		name: "Example OpenAI key",
		kind: "api_key",
		enabled: true,
		billing: "Own key",
		efforts: [],
		apiKey: { vendor: "openai", secretRef: "TEST_OPENAI_KEY" },
		models: {},
		monthlySpendLimitUsd: 0.1,
	};
	await engine.exec(`
			CREATE TABLE tedis (id text PRIMARY KEY);
			CREATE TABLE tedi_objectives (id text PRIMARY KEY);
			CREATE TABLE work_items (org_id text, id text, PRIMARY KEY (org_id, id));
			CREATE TABLE work_cases (org_id text, id text, PRIMARY KEY (org_id, id));
		`);
	const tables = [
		organizations,
		organizationMembers,
		projects,
		providerExecutionAttempts,
		tediCallCosts,
		workInteractions,
	];
	await engine.exec(tables.flatMap((table) => pgTableDdl(table)).join(";\n"));
	await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
			INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, role)
				VALUES ('1', 'org', 'u-admin', 'd1', 'admin@example.test', 'admin'),
				       ('2', 'org', 'u-owner', 'd2', 'owner@example.test', 'owner'),
				       ('3', 'org', 'u-member', 'd3', 'member@example.test', 'member');
		`);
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
	await appendRunnerPolicyRevision(db, {
		organizationId: "org",
		expectedRevision: 0,
		policy: {
			...platformRunnerPolicy,
			providers: {
				[providerId]: provider,
				"key/openai": {
					...provider,
					name: "Other OpenAI key",
					apiKey: { vendor: "openai", secretRef: "OTHER_TEST_OPENAI_KEY" },
				},
			},
		},
		updatedAt: now.toISOString(),
		updatedBy: "u-owner",
	});
	const record = (id: string, cost: number, when = now) =>
		engine.query(
			`
				INSERT INTO tedi_call_costs (id, gateway_log_id, org_id, gateway_id, snapshot_at, model, provider, source, estimated_cost_usd)
				VALUES ($1, $1, 'org', $2, $3, 'example-model', 'openai', $4, $5)
			`,
			[
				id,
				OWN_KEY_ATTEMPT_GATEWAY_ID,
				when.toISOString(),
				`${providerId}:runner`,
				cost,
			],
		);
	const cards = async () =>
		(
			await engine.query<{
				id: string;
				percent: string;
				target_id: string;
				prompt: string;
			}>(
				`
			SELECT id, metadata->>'percent' AS percent, target_id, prompt FROM work_interactions
			WHERE metadata->>'schema' = $1 AND status = 'open'
			ORDER BY (metadata->>'percent')::integer, target_id
		`,
				[PROVIDER_SPEND_NOTICE_SCHEMA],
			)
		).rows;
	const limitProblem = () =>
		relaySpendLimitProblem(
			db,
			"org",
			{
				vendor: "openai",
				providerId,
				provider: provider,
			},
			now,
		);
	return { db, engine, close, now, providerId, record, cards, limitProblem };
}

it("delivers each threshold once to admins for the specific key that reaches it", async () => {
	const { db, close, now, record, cards, limitProblem } =
		await setupSpendNotices();
	try {
		await record("prior-month", 1, new Date("2026-11-12T10:00:00Z"));
		await record("below", 0.07);
		await deliverProviderSpendNotices(db, now);
		expect(await cards()).toEqual([]);
		await record("warning", 0.01);
		await deliverProviderSpendNotices(db, now);
		expect(await limitProblem()).toBeNull();
		expect(await cards()).toEqual([
			expect.objectContaining({ percent: "80", target_id: "u-admin" }),
			expect.objectContaining({ percent: "80", target_id: "u-owner" }),
		]);

		const [warning] = await cards();
		const card = await getWorkInteraction(db, {
			orgId: "org",
			interactionId: warning!.id,
		});
		expect(card?.projectId).toBeNull();
		expect(
			interactionDeckRoute(card!, undefined, undefined, now).route.destination,
		).toBe("deck");

		await record("blocked", 0.02);
		await Promise.all([
			deliverProviderSpendNotices(db, now),
			deliverProviderSpendNotices(db, now),
		]);
		expect(await limitProblem()).toContain("reached its monthly spend limit");
		expect(await cards()).toEqual([
			expect.objectContaining({ percent: "80", target_id: "u-admin" }),
			expect.objectContaining({ percent: "80", target_id: "u-owner" }),
			expect.objectContaining({
				percent: "100",
				target_id: "u-admin",
				prompt: expect.stringContaining(
					"/account/settings/models?provider=key%2Fopenai-example",
				),
			}),
			expect.objectContaining({ percent: "100", target_id: "u-owner" }),
		]);
	} finally {
		await close();
	}
});

it("sends only the 100% notice when spend jumps past the limit in one run", async () => {
	const { db, close, now, record, cards } = await setupSpendNotices();
	try {
		await record("jump", 0.15);
		await deliverProviderSpendNotices(db, now);
		expect(await cards()).toEqual([
			expect.objectContaining({ percent: "100", target_id: "u-admin" }),
			expect.objectContaining({ percent: "100", target_id: "u-owner" }),
		]);
	} finally {
		await close();
	}
});
