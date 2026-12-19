import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { apiKeys, apiKeyUsageReceipts } from "@tedix/db/schema/api-keys";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { enqueueApiKeyUsage } from "../services/request-write-queue";
import { installOrganizationLogFixture } from "../../test/organization-log-fixture";
import {
	buildAutomationSkillWorkflowInput,
	handleAutomationEventMessage,
} from "./automation-event-dispatch";
import { consumeAutomationEvents } from "./automation-events";

const commitmentWake = vi.hoisted(() => ({
	counts: { deferred: 0, budgetExhausted: 0 },
}));
vi.mock("@tedix/db/queries/work-items/commitment-wakes", async (original) => ({
	...(await original<object>()),
	getDueCommitmentWake: async (_db: unknown, id: string) => ({
		id,
		dueAt: new Date().toISOString(),
	}),
}));
vi.mock("./commitment-wakes", async (original) => ({
	...(await original<object>()),
	processCommitmentWakePage: async () => commitmentWake.counts,
}));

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

	it("warns once and acknowledges a malformed workspace summary", async () => {
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const outcome = await handleAutomationEventMessage(
			env,
			{ kind: "workspace_summary", usage: { privateValue: "example" } },
			{},
		);

		expect(outcome).toBe("ack");
		expect(warn).toHaveBeenCalledExactlyOnceWith({
			event: "workspace_summary.message_rejected",
			issueCount: 7,
			issuePaths: [
				"organizationId",
				"workspaceId",
				"revision",
				"usage",
				"runStatus",
			],
		});
	});

	it("warns once and retries when applying a workspace summary fails", async () => {
		using sqlite = new DatabaseSync(":memory:");
		const queueEnv = { DB: createD1Facade(sqlite) } as unknown as CloudflareEnv;
		const summaries = await import("@tedix/db/queries/os-workspaces/summaries");
		using apply = vi
			.spyOn(summaries, "applyOsWorkspaceSummary")
			.mockRejectedValueOnce(
				new Error("private query details", {
					cause: new TypeError("private input"),
				}),
			);
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const workspaceId = "0f0f0f0f-0000-4000-8000-000000000002";
		const outcome = await handleAutomationEventMessage(
			queueEnv,
			{
				kind: "workspace_summary",
				organizationId: ORG,
				workspaceId,
				revision: 1,
				usage: "{}",
				runStatus: "{}",
				workLinks: "[]",
				publishedAt: "2026-12-11T10:00:00.000Z",
			},
			{},
		);

		expect(apply).toHaveBeenCalledOnce();
		expect(outcome).toBe("retry");
		expect(warn).toHaveBeenCalledExactlyOnceWith({
			event: "workspace_summary.apply_failed",
			organizationId: ORG,
			workspaceId,
			exception: { type: "Error", cause: { type: "TypeError" } },
		});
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

	it("warns with the exception topology before retrying a thrown request filing", async () => {
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const outcome = await handleAutomationEventMessage(
			env,
			{
				kind: "request_filing",
				organizationId: ORG,
				userId: "user_1",
				ownerSubject: "owner_1",
			},
			{ message: { id: "msg-1", attempts: 2 } },
			{
				fileRequests: async () => {
					throw new TypeError("private filing details");
				},
			},
		);

		expect(outcome).toBe("retry");
		expect(warn).toHaveBeenCalledOnce();
		const line = JSON.parse(String(warn.mock.calls[0]?.[0]));
		expect(line).toMatchObject({
			event: "automation_events.retry",
			receivedKind: "request_filing",
			reason: "dispatch_threw",
			messageId: "msg-1",
			deliveryAttempt: 2,
			exception: { type: "TypeError" },
		});
	});
});

describe("consumeAutomationEvents", () => {
	it("retries a thrown commitment wake and still acks the next wake", async () => {
		const handler = await import("../services/commitment-wake-queue");
		using wake = vi
			.spyOn(handler, "handleCommitmentWakeMessage")
			.mockRejectedValueOnce(new Error("wake failed"))
			.mockResolvedValueOnce("ack");
		const first = {
			body: { kind: "commitment_wake", id: "first" },
			ack: vi.fn(),
			retry: vi.fn(),
		};
		const second = {
			body: { kind: "commitment_wake", id: "second" },
			ack: vi.fn(),
			retry: vi.fn(),
		};

		await consumeAutomationEvents(env, [first, second]);

		expect(wake).toHaveBeenNthCalledWith(1, env, first.body);
		expect(wake).toHaveBeenNthCalledWith(2, env, second.body);
		expect(first.retry).toHaveBeenCalledOnce();
		expect(first.ack).not.toHaveBeenCalled();
		expect(second.ack).toHaveBeenCalledOnce();
		expect(second.retry).not.toHaveBeenCalled();
	});

	it("leaves a deferred wake to the outbox but continues an unfinished page at once", async () => {
		using sqlite = new DatabaseSync(":memory:");
		const queueEnv = { DB: createD1Facade(sqlite) } as unknown as CloudflareEnv;
		vi.spyOn(console, "log").mockImplementation(() => {});
		const deliver = async (counts: typeof commitmentWake.counts) => {
			commitmentWake.counts = counts;
			const delivery = {
				body: { kind: "commitment_wake", id: "wake" },
				ack: vi.fn(),
				retry: vi.fn(),
			};
			await consumeAutomationEvents(queueEnv, [delivery]);
			return delivery;
		};
		expect(
			(await deliver({ deferred: 1, budgetExhausted: 1 })).ack,
		).toHaveBeenCalledOnce();
		expect(
			(await deliver({ deferred: 0, budgetExhausted: 1 })).retry.mock.calls,
		).toEqual([[]]);
	});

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

	it("appends one organization's change records one at a time", async () => {
		const store = installOrganizationLogFixture();
		const append = store.runtime.organizationLogAppend.bind(store.runtime);
		let inFlight = 0;
		let peak = 0;
		vi.spyOn(store.runtime, "organizationLogAppend").mockImplementation(
			async (organizationId, input) => {
				peak = Math.max(peak, ++inFlight);
				await new Promise((done) => setTimeout(done, 1));
				inFlight--;
				return append(organizationId, input);
			},
		);
		const deliveries = [1, 2, 3].map((n) => ({
			body: {
				kind: "gateway_change_record",
				organizationId: ORG,
				record: {
					id: `00000000-0000-4000-8000-00000000000${n}`,
					recordedAt: "2026-12-11T10:00:00.000Z",
					resource: "tool:get_example",
					operation: "get_example",
					actor: { id: "user", kind: "user", organizationId: ORG },
					source: { surface: "mcp_gateway" },
					decision: {
						verdict: "allow",
						gate: "tool_scope",
						reason: "allowed",
						riskTier: "read",
						blastRadius: "none",
					},
					outcome: "applied",
					argsHash: `hash-${n}`,
				},
			},
			ack: vi.fn(),
			retry: vi.fn(),
		}));
		vi.spyOn(console, "log").mockImplementation(() => {});
		await consumeAutomationEvents(env, deliveries);
		expect(deliveries.map(({ ack }) => ack.mock.calls.length)).toEqual([
			1, 1, 1,
		]);
		expect(peak).toBe(1);
		expect(store.records(ORG)).toHaveLength(3);
	});
});
