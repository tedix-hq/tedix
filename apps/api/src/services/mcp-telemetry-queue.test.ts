import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { McpTelemetryQueueEvent } from "./mcp-telemetry-queue";

import {
	computeTelemetryBatchCorrelation,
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

function emittedTelemetryLines(calls: unknown[][]) {
	return calls
		.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
		.filter((line) => line.event === "mcp.telemetry");
}

describe("processMcpTelemetryBatch", () => {
	beforeEach(() => vi.clearAllMocks());

	it("emits one bounded mcp.telemetry line per queued event", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const batch = McpTelemetryBatchQueueSchema.parse({
				kind: "mcp_telemetry_batch",
				organizationId: ORGANIZATION_ID,
				events: [
					event(0),
					{
						...event(1),
						actorId: "private-actor-id",
						metadata: { appId: "app-1", secret: "never-log-me" },
					},
				],
			});
			await processMcpTelemetryBatch(batch);
			const lines = emittedTelemetryLines(logSpy.mock.calls);
			expect(lines).toHaveLength(2);
			expect(lines[0]).toMatchObject({
				event: "mcp.telemetry",
				id: event(0).id,
				organizationId: ORGANIZATION_ID,
				action: "mcp.tool.execute",
				resourceType: "mcp_tool",
				toolName: "tool-0",
				occurredAt: "2026-11-28T15:00:00.000Z",
			});
			expect(lines[1]).toMatchObject({ id: event(1).id, appId: "app-1" });
			const raw = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
			expect(raw).not.toContain("private-actor-id");
			expect(raw).not.toContain("never-log-me");
		} finally {
			logSpy.mockRestore();
		}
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

	it("drains a queued message by emitting its lines and acking", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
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
			const correlation = await computeTelemetryBatchCorrelation(
				ORGANIZATION_ID,
				events.map((item) => item.id),
			);
			const outcomes: string[] = [];
			await consumeAutomationEvents(consumerEnv, [
				{
					id: "msg-telemetry-1",
					attempts: 1,
					body: {
						kind: "mcp_telemetry_batch",
						organizationId: ORGANIZATION_ID,
						events,
					},
					ack: () => outcomes.push("ack:1"),
					retry: () => outcomes.push("retry:1"),
				},
			]);
			expect(outcomes).toEqual(["ack:1"]);

			const parsed = logSpy.mock.calls.map(
				(call) => JSON.parse(String(call[0])) as Record<string, unknown>,
			);
			expect(
				parsed.filter((line) => line.event === "mcp.telemetry"),
			).toHaveLength(2);
			expect(
				parsed.find((line) => line.event === "mcp_telemetry_queue.emitted"),
			).toMatchObject({
				event: "mcp_telemetry_queue.emitted",
				receivedKind: "mcp_telemetry_batch",
				organizationId: ORGANIZATION_ID,
				messageId: "msg-telemetry-1",
				deliveryAttempt: 1,
				consumerRevision: "conssha2@ver-cons",
				eventCount: 2,
				correlationId: correlation.correlationId,
				firstEventId: correlation.firstEventId,
				lastEventId: correlation.lastEventId,
			});

			const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls]
				.map((call) => String(call[0]))
				.join("\n");
			expect(allLogs).not.toContain("private-actor-id");
			expect(allLogs).not.toContain("never-log-me");
		} finally {
			logSpy.mockRestore();
			warnSpy.mockRestore();
		}
	});
});
