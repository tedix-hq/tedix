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
	enqueueMcpTelemetryBatch,
	MCP_TELEMETRY_QUEUE_BATCH,
	McpTelemetryBatchQueueSchema,
	processMcpTelemetryBatch,
} from "./mcp-telemetry-queue";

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
});
