import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { McpTelemetryQueueEvent } from "./mcp-telemetry-queue";

const mocks = vi.hoisted(() => ({
	coreDb: vi.fn(() => ({ scoped: true })),
	insertMcpAuditEventsBatch: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: mocks.coreDb }));
vi.mock("@tedix/db/queries/audit", () => ({
	insertMcpAuditEventsBatch: mocks.insertMcpAuditEventsBatch,
}));

import {
	computeTelemetryBatchCorrelation,
	enqueueMcpTelemetryBatch,
	MCP_TELEMETRY_QUEUE_BATCH,
	McpTelemetryBatchQueueSchema,
	processMcpTelemetryBatch,
} from "./mcp-telemetry-queue";
import { consumeAutomationEvents } from "../jobs/automation-events";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";

function event(index: number): McpTelemetryQueueEvent {
	return {
		id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
		actorId: "caller",
		actorType: "user",
		action: "mcp.tool.execute",
		resourceType: "mcp_tool",
		resourceId: `tool-${index}`,
		occurredAt: "2026-11-28T15:00:00.000Z",
	};
}

function envWithQueue(sendBatch = vi.fn().mockResolvedValue({})) {
	return {
		env: { AUTOMATION_EVENTS: { sendBatch } } as unknown as CloudflareEnv,
		sendBatch,
	};
}

describe("enqueueMcpTelemetryBatch", () => {
	beforeEach(() => vi.clearAllMocks());

	it("splits a contract-sized batch into bounded queue messages", async () => {
		const { env, sendBatch } = envWithQueue();
		const events = Array.from({ length: 45 }, (_, index) => event(index));
		await enqueueMcpTelemetryBatch(env, ORGANIZATION_ID, events);
		expect(sendBatch).toHaveBeenCalledTimes(1);
		const messages = sendBatch.mock.calls[0]![0] as {
			body: { kind: string; organizationId: string; events: unknown[] };
		}[];
		expect(messages.map((message) => message.body.events.length)).toEqual([
			MCP_TELEMETRY_QUEUE_BATCH,
			MCP_TELEMETRY_QUEUE_BATCH,
			5,
		]);
		for (const message of messages) {
			expect(message.body.kind).toBe("mcp_telemetry_batch");
			expect(message.body.organizationId).toBe(ORGANIZATION_ID);
		}
		expect(messages[0]!.body.events[0]).toMatchObject({
			id: events[0]!.id,
			occurredAt: events[0]!.occurredAt,
		});
	});

	it("throws without the queue binding so the caller can fall back", async () => {
		await expect(
			enqueueMcpTelemetryBatch({} as CloudflareEnv, ORGANIZATION_ID, [
				event(0),
			]),
		).rejects.toThrow("Telemetry queue unavailable");
	});

	it("logs opaque batch correlation only after sendBatch acceptance and omits payload content", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const sendBatch = vi
				.fn()
				.mockRejectedValueOnce(new Error("queue down"))
				.mockResolvedValueOnce({});
			const env = {
				AUTOMATION_EVENTS: { sendBatch },
				GIT_SHA: "producer1234",
				CF_VERSION_METADATA: { id: "ver-prod-1" },
			} as unknown as CloudflareEnv;
			const sensitiveEvents: McpTelemetryQueueEvent[] = [
				{
					...event(1),
					actorId: "sensitive-actor-email@example.com",
					resourceId: "secret-tool-name",
					metadata: { secretPrompt: "do-not-log-this" },
				},
				{
					...event(2),
					actorId: "sensitive-actor-2",
					metadata: { token: "super-secret-value" },
				},
			];

			await expect(
				enqueueMcpTelemetryBatch(env, ORGANIZATION_ID, sensitiveEvents),
			).rejects.toThrow("queue down");
			expect(logSpy).not.toHaveBeenCalled();

			await enqueueMcpTelemetryBatch(env, ORGANIZATION_ID, sensitiveEvents);
			expect(logSpy).toHaveBeenCalledTimes(1);
			const raw = String(logSpy.mock.calls[0]![0]);
			expect(raw).not.toContain("sensitive-actor");
			expect(raw).not.toContain("secret-tool-name");
			expect(raw).not.toContain("do-not-log-this");
			expect(raw).not.toContain("super-secret-value");

			const record = JSON.parse(raw) as Record<string, unknown>;
			const expected = await computeTelemetryBatchCorrelation(
				ORGANIZATION_ID,
				sensitiveEvents.map((item) => item.id),
			);
			expect(record).toMatchObject({
				event: "mcp_telemetry_queue.sent",
				receivedKind: "mcp_telemetry_batch",
				organizationId: ORGANIZATION_ID,
				producerRevision: "producer1234@ver-prod-1",
				batchIndex: 0,
				batchTotal: 1,
				eventCount: 2,
				correlationId: expected.correlationId,
				firstEventId: expected.firstEventId,
				lastEventId: expected.lastEventId,
			});
		} finally {
			logSpy.mockRestore();
		}
	});
});

describe("processMcpTelemetryBatch", () => {
	beforeEach(() => vi.clearAllMocks());

	it("writes queued events through the shared telemetry batch insert", async () => {
		const { env } = envWithQueue();
		const batch = McpTelemetryBatchQueueSchema.parse({
			kind: "mcp_telemetry_batch",
			organizationId: ORGANIZATION_ID,
			events: [event(0), { ...event(1), metadata: { appId: "app-1" } }],
		});
		await processMcpTelemetryBatch(env, batch);
		expect(mocks.coreDb).toHaveBeenCalledWith(env);
		expect(mocks.insertMcpAuditEventsBatch).toHaveBeenCalledWith(
			{ scoped: true },
			[
				expect.objectContaining({
					id: event(0).id,
					organizationId: ORGANIZATION_ID,
					actorId: "caller",
					actorType: "user",
					action: "mcp.tool.execute",
					resourceType: "mcp_tool",
					resourceId: "tool-0",
					occurredAt: new Date("2026-11-28T15:00:00.000Z"),
				}),
				expect.objectContaining({
					id: event(1).id,
					metadata: { appId: "app-1" },
				}),
			],
		);
	});

	it("rejects oversized or non-telemetry bodies as poison", () => {
		const base = {
			kind: "mcp_telemetry_batch",
			organizationId: ORGANIZATION_ID,
		};
		expect(
			McpTelemetryBatchQueueSchema.safeParse({
				...base,
				events: Array.from(
					{ length: MCP_TELEMETRY_QUEUE_BATCH + 1 },
					(_, index) => event(index),
				),
			}).success,
		).toBe(false);
		expect(
			McpTelemetryBatchQueueSchema.safeParse({
				...base,
				events: [{ ...event(0), action: "audit.read" }],
			}).success,
		).toBe(false);
		expect(
			McpTelemetryBatchQueueSchema.safeParse({
				...base,
				kind: "other",
				events: [event(0)],
			}).success,
		).toBe(false);
	});

	it("correlates send, retry, committed insert and deduplicated redelivery with bounded counts", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const sent: { body: unknown }[] = [];
			const sendBatch = vi.fn(async (batch: { body: unknown }[]) => {
				sent.push(...batch);
			});
			const producerEnv = {
				AUTOMATION_EVENTS: { sendBatch },
				GIT_SHA: "prodsha1",
				CF_VERSION_METADATA: { id: "ver-prod" },
			} as unknown as CloudflareEnv;
			const consumerEnv = {
				GIT_SHA: "conssha2",
				CF_VERSION_METADATA: { id: "ver-cons" },
			} as unknown as CloudflareEnv;

			const events = [
				{
					...event(10),
					actorId: "private-actor-id",
					metadata: { secret: "never-log-me" },
				},
				event(11),
			];
			await enqueueMcpTelemetryBatch(producerEnv, ORGANIZATION_ID, events);
			expect(sent).toHaveLength(1);
			const sentLog = JSON.parse(String(logSpy.mock.calls[0]![0])) as Record<
				string,
				unknown
			>;

			// Attempt 1: persistence throws -> retries without a committed log.
			mocks.insertMcpAuditEventsBatch.mockRejectedValueOnce(
				new Error("transient db error"),
			);
			const outcomes: string[] = [];
			await consumeAutomationEvents(consumerEnv, [
				{
					id: "msg-telemetry-1",
					attempts: 1,
					body: sent[0]!.body,
					ack: () => outcomes.push("ack:1"),
					retry: () => outcomes.push("retry:1"),
				},
			]);
			expect(outcomes).toEqual(["retry:1"]);
			expect(logSpy).toHaveBeenCalledTimes(1);
			const retryLog = JSON.parse(String(warnSpy.mock.calls[0]![0])) as Record<
				string,
				unknown
			>;
			expect(retryLog).toMatchObject({
				event: "mcp_telemetry_queue.retry",
				receivedKind: "mcp_telemetry_batch",
				messageId: "msg-telemetry-1",
				deliveryAttempt: 1,
				consumerRevision: "conssha2@ver-cons",
				eventCount: 2,
				correlationId: sentLog.correlationId,
				firstEventId: sentLog.firstEventId,
				lastEventId: sentLog.lastEventId,
			});

			// Attempt 2: persistence commits both rows.
			mocks.insertMcpAuditEventsBatch.mockResolvedValueOnce({
				attemptedCount: 2,
				insertedCount: 2,
				deduplicatedCount: 0,
			});
			await consumeAutomationEvents(consumerEnv, [
				{
					id: "msg-telemetry-1",
					attempts: 2,
					body: sent[0]!.body,
					ack: () => outcomes.push("ack:2"),
					retry: () => outcomes.push("retry:2"),
				},
			]);
			expect(outcomes).toEqual(["retry:1", "ack:2"]);
			const committedLog = JSON.parse(
				String(logSpy.mock.calls[1]![0]),
			) as Record<string, unknown>;
			expect(committedLog).toMatchObject({
				event: "mcp_telemetry_queue.committed",
				receivedKind: "mcp_telemetry_batch",
				organizationId: ORGANIZATION_ID,
				messageId: "msg-telemetry-1",
				deliveryAttempt: 2,
				consumerRevision: "conssha2@ver-cons",
				eventCount: 2,
				insertedCount: 2,
				deduplicatedCount: 0,
				dedupOutcome: "all_inserted",
				correlationId: sentLog.correlationId,
				firstEventId: sentLog.firstEventId,
				lastEventId: sentLog.lastEventId,
			});

			// Attempt 3 (redelivery): all rows deduplicated.
			mocks.insertMcpAuditEventsBatch.mockResolvedValueOnce({
				attemptedCount: 2,
				insertedCount: 0,
				deduplicatedCount: 2,
			});
			await consumeAutomationEvents(consumerEnv, [
				{
					id: "msg-telemetry-1",
					attempts: 3,
					body: sent[0]!.body,
					ack: () => outcomes.push("ack:3"),
					retry: () => outcomes.push("retry:3"),
				},
			]);
			expect(outcomes).toEqual(["retry:1", "ack:2", "ack:3"]);
			const dedupLog = JSON.parse(String(logSpy.mock.calls[2]![0])) as Record<
				string,
				unknown
			>;
			expect(dedupLog).toMatchObject({
				event: "mcp_telemetry_queue.committed",
				messageId: "msg-telemetry-1",
				deliveryAttempt: 3,
				eventCount: 2,
				insertedCount: 0,
				deduplicatedCount: 2,
				dedupOutcome: "all_deduplicated",
				correlationId: sentLog.correlationId,
			});

			// Privacy: no actorId or payload metadata leaked in any log line.
			const allLogs = [
				...logSpy.mock.calls.map((call) => String(call[0])),
				...warnSpy.mock.calls.map((call) => String(call[0])),
			].join("\n");
			expect(allLogs).not.toContain("private-actor-id");
			expect(allLogs).not.toContain("never-log-me");
		} finally {
			logSpy.mockRestore();
			warnSpy.mockRestore();
		}
	});
});
