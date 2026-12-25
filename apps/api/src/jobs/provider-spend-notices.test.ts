import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { interactionDeckRoute } from "@tedix/api-contract/utils/deck-routing";
import { OWN_KEY_ATTEMPT_GATEWAY_ID } from "@tedix/db/queries/billing/provider-key-spend";
import { appendRunnerPolicyRevision } from "@tedix/db/queries/runner-policy";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { expect, it } from "vite-plus/test";
import { relaySpendLimitProblem } from "../services/attempt-gateway-spend";
import { deliverProviderSpendNotices } from "./provider-spend-notices";
import { PROVIDER_SPEND_NOTICE_SCHEMA } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";

async function setupSpendNotices() {
	const { db, engine, close } = await createMigratedPostgres();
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
			INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
			INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, role)
				VALUES ('1', 'org', 'u-admin', 'd1', 'admin@example.test', 'admin'),
				       ('2', 'org', 'u-owner', 'd2', 'owner@example.test', 'owner'),
				       ('3', 'org', 'u-member', 'd3', 'member@example.test', 'member');
		`);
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
