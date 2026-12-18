import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const createEvent = vi.fn();
const createTelemetryBatch = vi.fn();
const recordVerifiedMcpExecution = vi.fn();

vi.mock("../../lib/api-client", () => ({
	getApiClient: vi.fn(() => ({
		audit: { createEvent, createTelemetryBatch },
		externalAgentIdentity: { recordVerifiedMcpExecution },
	})),
}));

import { getApiClient } from "../../lib/api-client";

import { truncateErrorMessage, emitMcpAuditEvent } from "./analytics";
import { enqueueMcpAuditEvent } from "./audit-batch";

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
	await vi.runAllTimersAsync();
	vi.useRealTimers();
});

describe("MCP caller telemetry helpers", () => {
	it("redacts credentials embedded in ordinary error strings before telemetry", () => {
		const bearer = [
			`eyJ${"a".repeat(12)}`,
			"b".repeat(12),
			"c".repeat(12),
		].join(".");
		const github = `ghp_${"1".repeat(20)}`;
		const message = truncateErrorMessage(
			`upstream rejected Authorization: Bearer ${bearer} and key ${github}`,
		);
		expect(message).not.toContain("eyJ");
		expect(message).not.toContain("ghp_");
		expect(message).toContain("[REDACTED]");
	});

	it("releases the shared audit flush at the upload deadline and logs once", async () => {
		const apiClient = await vi.importActual<
			typeof import("../../lib/api-client")
		>("../../lib/api-client");
		vi.mocked(getApiClient).mockImplementationOnce(apiClient.getApiClient);
		const fetch = vi.fn(() => new Promise<Response>(() => {}));
		const service = { fetch } as unknown as Fetcher;
		const organizationId = "00000000-0000-4000-8000-000000000001";
		const event = {
			actorId: "actor",
			actorType: "user" as const,
			action: "mcp.tool.execute",
			resourceType: "mcp_tool",
			occurredAt: "2026-12-12T09:34:08.000Z",
		};
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms) => {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), ms);
				return controller.signal;
			});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const first = enqueueMcpAuditEvent(service, organizationId, event);
			const second = enqueueMcpAuditEvent(service, organizationId, event);
			const flushed = vi.fn();
			const callers = Promise.all([first, second]).then(flushed);

			await vi.advanceTimersByTimeAsync(1_000);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(timeout).toHaveBeenCalledWith(10_000);
			await vi.advanceTimersByTimeAsync(9_999);
			expect(flushed).not.toHaveBeenCalled();
			expect(warn).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(flushed).toHaveBeenCalledWith([undefined, undefined]);
			await callers;
			expect(warn).toHaveBeenCalledExactlyOnceWith(
				JSON.stringify({
					event: "mcp.audit.batch_failed",
					organizationId,
					eventCount: 2,
				}),
			);
		} finally {
			timeout.mockRestore();
			warn.mockRestore();
		}
	});

	it("gives each verified call in one trace its own receipt key", async () => {
		const env = { API_SERVICE: {} } as unknown as CloudflareEnv;
		const pending: Promise<unknown>[] = [];
		for (const success of [true, false]) {
			emitMcpAuditEvent(
				env,
				{
					timestamp: "2026-12-12T09:34:08.000Z",
					eventType: "tool_call",
					appId: "app",
					organizationId: "org",
					toolName: "content_get",
					authType: "external_agent",
					traceId: "trace",
					success,
					metadata: {
						externalAgentPrincipalId: "principal",
						externalAgentSessionId: "session",
						externalAgentClientRecordId: "client",
						externalAgentRequestStartedAt: "2026-12-12T09:34:00.000Z",
					},
				},
				(promise) => pending.push(promise),
			);
		}
		await vi.runAllTimersAsync();
		await Promise.all(pending);
		expect(recordVerifiedMcpExecution).toHaveBeenCalledWith(
			expect.objectContaining({
				requestStartedAt: "2026-12-12T09:34:00.000Z",
				occurredAt: "2026-12-12T09:34:08.000Z",
			}),
		);
		const targets = recordVerifiedMcpExecution.mock.calls.map(
			([input]) => input.targetId,
		);
		expect(targets).toHaveLength(2);
		expect(new Set(targets).size).toBe(2);
	});
});
