import type { McpServer } from "@modelcontextprotocol/server";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import {
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vite-plus/test";
import * as z from "zod";

const { enterSpanSpy, setSpanAttributeSpy } = vi.hoisted(() => ({
	enterSpanSpy: vi.fn(),
	setSpanAttributeSpy: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
	tracing: { enterSpan: enterSpanSpy },
}));

vi.mock("../utils/analytics", async () => {
	const actual =
		await vi.importActual<typeof import("../utils/analytics")>(
			"../utils/analytics",
		);
	return {
		...actual,
		trackMcpEvent: vi.fn(),
		emitMcpAuditEvent: vi.fn(),
	};
});

import { emitMcpAuditEvent, trackMcpEvent } from "../utils/analytics";
import { wrapPromptGetTelemetry } from "./prompts-telemetry";
import { requestPhaseTimings } from "../phase-timings";
import { wrapToolCallTelemetry } from "./telemetry";

function makeServerCtx() {
	return {
		env: {} as never,
		ctx: { waitUntil: () => undefined } as never,
		appId: "app-uuid",
		appSlug: "test-app",
		app: { organizationId: "org-uuid" } as never,
		callerIdentity: {
			userId: "user-uuid",
			tediId: "tedi-uuid",
			clientId: "client-id",
			authType: "user" as const,
			scopes: ["mcp:apps.read", "mcp:observe.read"],
		} as never,
		traceId: "trace-uuid",
	};
}

// Each test gets fresh mocks
const trackSpy = trackMcpEvent as unknown as MockInstance;
const auditSpy = emitMcpAuditEvent as unknown as MockInstance;

beforeEach(() => {
	trackSpy.mockClear();
	auditSpy.mockClear();
	enterSpanSpy.mockReset();
	setSpanAttributeSpy.mockClear();
	enterSpanSpy.mockImplementation((_name, callback) =>
		callback({ setAttribute: setSpanAttributeSpy }),
	);
});

// =============================================================================
// CARDINALITY ASSERTIONS
// =============================================================================

describe("telemetry middleware — slow calls", () => {
	it("logs the slowest gateway step of a call over three seconds", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const ctx = makeServerCtx();
		const timings = requestPhaseTimings(ctx.ctx);
		timings.recordApi(
			"output-resolve;dur=15, output-revision;dur=3050, unrelated;dur=1",
		);
		const callback = wrapToolCallTelemetry(
			"tedix__choose_work_tool",
			ctx as never,
			async () => {
				await timings.measure("policy", () =>
					timings.step("record_policy_approval", async () => {
						await vi.advanceTimersByTimeAsync(3200);
					}),
				);
				return { content: [] };
			},
		);
		await callback({}, {} as never);
		vi.useRealTimers();
		const line = warn.mock.calls
			.map(([entry]) => entry)
			.find((entry) => entry?.event === "tool_call.slow");
		expect(line).toMatchObject({
			event: "tool_call.slow",
			toolName: "tedix__choose_work_tool",
			traceId: "trace-uuid",
			slowestStep: "record_policy_approval",
			phaseMs: { policy: expect.any(Number) },
			apiPhaseMs: { "output-resolve": 15, "output-revision": 3050 },
			stepMs: { record_policy_approval: expect.any(Number) },
		});
		warn.mockRestore();
	});

	async function slowLinesForWait(gatewayMs: number, handlerMs: number) {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const ctx = makeServerCtx();
		requestPhaseTimings(ctx.ctx);
		await vi.advanceTimersByTimeAsync(gatewayMs);
		const callback = wrapToolCallTelemetry(
			"tedix__wait_work_item",
			ctx as never,
			async () => {
				await vi.advanceTimersByTimeAsync(handlerMs);
				return { content: [] };
			},
		);
		await callback({}, {} as never);
		vi.useRealTimers();
		const lines = warn.mock.calls
			.map(([entry]) => entry)
			.filter((entry) => entry?.event === "tool_call.slow");
		warn.mockRestore();
		return lines;
	}

	it("does not warn on a wait_work_item poll that holds its 25 s window", async () => {
		expect(await slowLinesForWait(300, 25_100)).toEqual([]);
	});

	it("still warns on a long poll whose gateway was slow before the tool", async () => {
		expect(await slowLinesForWait(3_500, 25_000)).toMatchObject([
			{ toolName: "tedix__wait_work_item", beforeToolMs: 3_500 },
		]);
	});

	it("still warns on a long poll that overruns its window", async () => {
		expect(await slowLinesForWait(300, 29_000)).toHaveLength(1);
	});
});

describe("telemetry middleware — exactly-one cardinality", () => {
	it("audits a multi-organization secret denial against the selected organization", async () => {
		const ctx = {
			...makeServerCtx(),
			appSlug: "connect",
			app: { organizationId: null },
			appMetadata: { mcpConfig: { multiOrgConsent: true } },
			callerIdentity: {
				authType: "oauth",
				userId: "user-uuid",
				scopes: ["mcp:apps.read", "mcp:observe.read"],
				verifiedMultiOrgOrganizations: [
					{
						organizationId: "org-target",
						descopeTenantId: "tenant-target",
						gatewaySlug: "sample",
					},
				],
			},
		};
		const callback = wrapToolCallTelemetry(
			"sample__create_ticket",
			ctx as never,
			async () => ({
				content: [
					{ type: "text" as const, text: "Blocked by GitHub token pattern" },
				],
				isError: true,
				_meta: {
					"com.tedix/security": {
						gate: "secret_egress",
						gateDecision: "deny",
						gateReason: "secret_detected",
						denialReason: "SECRET_EGRESS_DENIED",
					},
				},
			}),
			{
				toolId: "sample__create_ticket",
				config: { _multiOrgOrganizationId: "org-target" },
				meta: null,
			},
		);

		await callback({}, {} as never);
		expect(trackSpy).toHaveBeenCalledOnce();
		expect(auditSpy).toHaveBeenCalledOnce();
		expect(trackSpy.mock.calls[0]?.[1]).toMatchObject({
			organizationId: "org-target",
			success: false,
			errorCode: "SECRET_EGRESS_DENIED",
			metadata: {
				gate: "secret_egress",
				gateDecision: "deny",
			},
		});
	});
});
