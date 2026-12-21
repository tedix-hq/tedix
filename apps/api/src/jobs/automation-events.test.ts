import { describe, expect, it, vi } from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { enqueueApiKeyUsage } from "../services/request-write-queue";
import {
	migratedCoreDatabase,
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { installOrganizationLogFixture } from "../../test/organization-log-fixture";
import {
	buildAutomationSkillWorkflowInput,
	handleAutomationEventMessage,
} from "./automation-event-dispatch";
import { consumeAutomationEvents } from "./automation-events";
import { processCommitmentWakePage } from "./commitment-wakes";

vi.mock("@tedix/db/queries/work-items/commitment-wakes", async (original) => ({
	...(await original<object>()),
	getDueCommitmentWake: async (_db: unknown, id: string) => ({
		id,
		dueAt: new Date().toISOString(),
	}),
}));
vi.mock("./commitment-wakes", async (original) => ({
	...(await original<object>()),
	processCommitmentWakePage: vi.fn(),
}));

const ORG = "0f0f0f0f-0000-4000-8000-000000000001";
const TEDI = "5eed0024-0000-4000-8000-000000000024";

const env = {} as CloudflareEnv;

function delivery(body: unknown) {
	return { body, ack: vi.fn(), retry: vi.fn() };
}

function queueEnv(core: { url: string }) {
	return {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
	} as unknown as CloudflareEnv;
}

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

	it("warns once and retries when applying a workspace summary fails", async () => {
		const queue = queueEnv(await migratedCoreDatabase());
		const summaries = await import("@tedix/db/queries/os-workspaces/summaries");
		using _apply = vi
			.spyOn(summaries, "applyOsWorkspaceSummary")
			.mockRejectedValueOnce(
				new Error("private query details", {
					cause: new TypeError("private input"),
				}),
			);
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const workspaceId = "0f0f0f0f-0000-4000-8000-000000000002";
		const outcome = await withCoreStore(queue, () =>
			handleAutomationEventMessage(queue, {
				kind: "workspace_summary",
				organizationId: ORG,
				workspaceId,
				revision: 1,
				usage: "{}",
				runStatus: "{}",
				workLinks: "[]",
				publishedAt: "2026-12-11T10:00:00.000Z",
			}),
		);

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
		expect(JSON.stringify(line)).not.toContain("private filing details");
	});
});

describe("consumeAutomationEvents", () => {
	it("acknowledges unsupported and malformed messages without dispatching or logging payloads", async () => {
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const dispatch = vi.fn(async () => ({ status: "queued" }));
		const messages = [
			delivery({ kind: "future_event" }),
			delivery({
				kind: "workspace_summary",
				usage: { privateValue: "example" },
			}),
		];
		await consumeAutomationEvents(
			env,
			messages,
			{},
			{
				runSkillWorkflow: dispatch,
				enqueueTediTurn: dispatch,
			},
		);
		for (const { ack, retry } of messages) {
			expect(ack).toHaveBeenCalledOnce();
			expect(retry).not.toHaveBeenCalled();
		}
		expect(dispatch).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: "workspace_summary.message_rejected" }),
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("privateValue");
	});

	it("retries a thrown commitment wake and still acks the next wake", async () => {
		const handler = await import("../services/commitment-wake-queue");
		using _wake = vi
			.spyOn(handler, "handleCommitmentWakeMessage")
			.mockRejectedValueOnce(new Error("wake failed"))
			.mockResolvedValueOnce("ack");
		const first = delivery({ kind: "commitment_wake", id: "first" });
		const second = delivery({ kind: "commitment_wake", id: "second" });

		await consumeAutomationEvents(env, [first, second]);

		expect(first.retry).toHaveBeenCalledOnce();
		expect(first.ack).not.toHaveBeenCalled();
		expect(second.ack).toHaveBeenCalledOnce();
		expect(second.retry).not.toHaveBeenCalled();
	});

	it("leaves a deferred wake to the outbox but continues an unfinished page at once", async () => {
		const queue = queueEnv(await migratedCoreDatabase());
		using _log = vi.spyOn(console, "log").mockImplementation(() => {});
		const deferred = delivery({ kind: "commitment_wake", id: "deferred" });
		const unfinished = delivery({ kind: "commitment_wake", id: "unfinished" });
		vi.mocked(processCommitmentWakePage)
			.mockResolvedValueOnce({ deferred: 1, budgetExhausted: 1 })
			.mockResolvedValueOnce({ deferred: 0, budgetExhausted: 1 });
		await withCoreStore(queue, () =>
			consumeAutomationEvents(queue, [deferred, unfinished]),
		);
		expect(deferred.ack).toHaveBeenCalledOnce();
		expect(unfinished.retry).toHaveBeenCalledExactlyOnceWith();
	});

	it("updates API-key usage only after queue delivery and only once per event", async () => {
		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, ORG);
		await core.engine
			.exec(`INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview)
			VALUES ('key', '${ORG}', 'example', 'hash', 'preview')`);
		const key = { id: "key", organizationId: ORG };
		const send = vi
			.fn<(body: unknown) => Promise<void>>()
			.mockResolvedValue(undefined);
		const usageEnv = {
			...queueEnv(core),
			AUTOMATION_EVENTS: { send },
		} as unknown as CloudflareEnv;
		await enqueueApiKeyUsage(usageEnv, key);
		await enqueueApiKeyUsage(usageEnv, key);
		const counts = async () =>
			(
				await core.engine.query(
					"SELECT total_requests::int AS total_requests FROM api_keys",
				)
			).rows;
		expect(await counts()).toEqual([{ total_requests: 0 }]);
		const deliveries = send.mock.calls.map(([body]) => delivery(body));
		const consume = () =>
			withCoreStore(usageEnv, () =>
				consumeAutomationEvents(usageEnv, deliveries),
			);
		// The receipts table is unavailable: nothing is counted and both retry.
		await core.engine.exec(
			"ALTER TABLE api_key_usage_receipts RENAME TO api_key_usage_receipts_unavailable",
		);
		await consume();
		expect(await counts()).toEqual([{ total_requests: 0 }]);
		for (const { retry } of deliveries) expect(retry).toHaveBeenCalledOnce();
		await core.engine.exec(
			"ALTER TABLE api_key_usage_receipts_unavailable RENAME TO api_key_usage_receipts",
		);
		await consume();
		await consume();
		expect(await counts()).toEqual([{ total_requests: 2 }]);
		for (const { ack } of deliveries) expect(ack).toHaveBeenCalledTimes(2);
	});

	it("keeps change records in their organization's log and appends in order", async () => {
		const otherOrg = "0f0f0f0f-0000-4000-8000-000000000002";
		const store = installOrganizationLogFixture();
		const append = store.runtime.organizationLogAppend.bind(store.runtime);
		let inFlight = 0;
		let peak = 0;
		using _append = vi
			.spyOn(store.runtime, "organizationLogAppend")
			.mockImplementation(async (organizationId, input) => {
				if (organizationId !== ORG) return append(organizationId, input);
				peak = Math.max(peak, ++inFlight);
				await new Promise((done) => setTimeout(done, 1));
				inFlight--;
				return append(organizationId, input);
			});
		const deliveries = [ORG, otherOrg, ORG].map((organizationId, index) =>
			delivery({
				kind: "gateway_change_record",
				organizationId,
				record: {
					id: `00000000-0000-4000-8000-00000000000${index + 1}`,
					recordedAt: "2026-12-11T10:00:00.000Z",
					resource: "tool:get_example",
					operation: "get_example",
					actor: { id: "user", kind: "user", organizationId },
					source: { surface: "mcp_gateway" },
					decision: {
						verdict: "allow",
						gate: "tool_scope",
						reason: "allowed",
						riskTier: "read",
						blastRadius: "none",
					},
					outcome: "applied",
					argsHash: `hash-${index + 1}`,
				},
			}),
		);
		using _log = vi.spyOn(console, "log").mockImplementation(() => {});
		await consumeAutomationEvents(env, deliveries);
		expect(peak).toBe(1);
		expect(store.records(ORG).map(({ argsHash }) => argsHash)).toEqual([
			"hash-1",
			"hash-3",
		]);
		expect(store.records(otherOrg).map(({ argsHash }) => argsHash)).toEqual([
			"hash-2",
		]);
	});
});
