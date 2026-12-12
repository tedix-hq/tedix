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
					},
				},
				(promise) => pending.push(promise),
			);
		}
		await vi.runAllTimersAsync();
		await Promise.all(pending);
		const targets = recordVerifiedMcpExecution.mock.calls.map(
			([input]) => input.targetId,
		);
		expect(targets).toHaveLength(2);
		expect(new Set(targets).size).toBe(2);
	});
});
