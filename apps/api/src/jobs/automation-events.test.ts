import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { apiKeys, apiKeyUsageReceipts } from "@tedix/db/schema/api-keys";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { enqueueApiKeyUsage } from "../services/request-write-queue";
import {
	buildAutomationSkillWorkflowInput,
	consumeAutomationEvents,
	handleAutomationEventMessage,
} from "./automation-events";

const ORG = "0f0f0f0f-0000-4000-8000-000000000001";
const TEDI = "5eed0024-0000-4000-8000-000000000024";

const env = {} as CloudflareEnv;

describe("handleAutomationEventMessage", () => {
	it("preserves the reviewed revision separately from untrusted workflow parameters", () => {
		const input = buildAutomationSkillWorkflowInput({
			kind: "skill_workflow",
			organizationId: ORG,
			tediId: TEDI,
			skillId: "skill",
			expectedSkillRevision: 7,
			params: { expectedSkillRevision: 99 },
			idempotencyKey: "revision:7",
		});
		expect(input.expectedSkillRevision).toBe(7);
		expect(input.params.expectedSkillRevision).toBe(99);
	});
	it("acks poison messages without dispatching (never retry-loops)", async () => {
		let dispatched = false;
		const outcome = await handleAutomationEventMessage(
			env,
			{ kind: "nope", garbage: true },
			{},
			{
				runSkillWorkflow: async () => {
					dispatched = true;
					return { status: "queued" };
				},
				enqueueTediTurn: async () => {
					dispatched = true;
					return { status: "queued" };
				},
			},
		);
		expect(outcome).toBe("ack");
		expect(dispatched).toBe(false);
	});

	it("retries a failed tedi_turn dispatch", async () => {
		const outcome = await handleAutomationEventMessage(
			env,
			{
				kind: "tedi_turn",
				organizationId: ORG,
				tediId: TEDI,
				content: "run the weekly report",
				idempotencyKey: "turn:1",
			},
			{},
			{ enqueueTediTurn: async () => ({ status: "failed" }) },
		);
		expect(outcome).toBe("retry");
	});
});

describe("consumeAutomationEvents", () => {
	it("updates API-key usage only after queue delivery and only once per event", async () => {
		using sqlite = new DatabaseSync(":memory:");
		sqlite.exec(schemaDdl(organizations, apiKeys));
		sqlite.exec(`PRAGMA foreign_keys = OFF;
			INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview)
			VALUES ('key', '${ORG}', 'example', 'hash', 'preview');`);
		const key = { id: "key", organizationId: ORG };
		const send = vi
			.fn<(body: unknown) => Promise<void>>()
			.mockResolvedValue(undefined);
		const env = {
			DB: createD1Facade(sqlite),
			AUTOMATION_EVENTS: { send },
		} as unknown as CloudflareEnv;
		await enqueueApiKeyUsage(env, key, { userAgent: "example client" });
		await enqueueApiKeyUsage(env, key);
		const counts = () =>
			sqlite.prepare("SELECT total_requests FROM api_keys").get();
		expect(counts()).toEqual({ total_requests: 0 });
		const deliveries = send.mock.calls.map(([body]) => ({
			body,
			ack: vi.fn(),
			retry: vi.fn(),
		}));
		await consumeAutomationEvents(env, deliveries);
		expect(counts()).toEqual({ total_requests: 0 });
		expect(deliveries.map(({ retry }) => retry.mock.calls.length)).toEqual([
			1, 1,
		]);
		sqlite.exec(schemaDdl(apiKeyUsageReceipts));
		await consumeAutomationEvents(env, deliveries);
		await consumeAutomationEvents(env, deliveries);
		expect(counts()).toEqual({ total_requests: 2 });
		expect(deliveries.map(({ ack }) => ack.mock.calls.length)).toEqual([2, 2]);
	});
});
