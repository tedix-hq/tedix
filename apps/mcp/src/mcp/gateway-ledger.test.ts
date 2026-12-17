import { describeGovernanceConformance } from "@tedix/agent-governance/conformance";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import type {
	ChangeRecordInput,
	LedgerQuery,
} from "@tedix/agent-governance/types";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	GatewayChangeRecordInputSchema,
	GatewayLedgerQuerySchema,
} from "@tedix/api-contract/schemas/audit";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	GatewayAccountabilityAdapter,
	LEDGER_BACKGROUND_WRITE_TIMEOUT_MS,
} from "./gateway-accountability-adapter";
import {
	admitGatewayCall,
	guardGatewayCall,
	recordGatewayRefusal,
} from "./gateway-guard";
import type { ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
import * as toolExecution from "./tool-execution";
import * as analytics from "./utils/analytics";
import * as registerWidget from "./utils/register-widget";
import { registerDynamicTool } from "./widget-tool-registration";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

type StoredRecord = Record<string, unknown> & {
	id: string;
	sequence: number;
	resource: string;
	actor: { id: string };
};

/**
 * The gateway adapter over a stand-in for the organization's log store: one
 * chain per organization, each id stored once. The API procedures between
 * them are stood in for by their contract schemas and the organization the
 * gateway's client is bound to.
 */
function setup() {
	const stores = new Map<string, StoredRecord[]>();
	const storeOf = (orgId: string) => {
		const records = stores.get(orgId) ?? [];
		stores.set(orgId, records);
		return records;
	};
	const context = (orgId = "org-a") => {
		const records = storeOf(orgId);
		return {
			app: { organizationId: orgId },
			apiClient: {
				audit: {
					appendChangeRecord: async (input: ChangeRecordInput) => {
						const parsed = GatewayChangeRecordInputSchema.parse(input);
						const id = parsed.id ?? crypto.randomUUID();
						const existing = records.find((record) => record.id === id);
						if (existing) return structuredClone(existing);
						const record = {
							...parsed,
							actor: { ...parsed.actor, organizationId: orgId },
							id,
							sequence: records.length + 1,
							recordedAt: parsed.recordedAt ?? new Date().toISOString(),
						};
						records.push(record);
						return structuredClone(record);
					},
					listChangeRecords: async (query: LedgerQuery) => {
						const q = GatewayLedgerQuerySchema.parse(query);
						return structuredClone(
							records
								.filter(
									(record) =>
										(q.resource === undefined ||
											record.resource === q.resource) &&
										(q.actorId === undefined ||
											record.actor.id === q.actorId) &&
										(q.afterSequence === undefined ||
											record.sequence > q.afterSequence),
								)
								.slice(0, q.limit),
						);
					},
					getChangeRecord: async ({ id }: { id: string }) =>
						structuredClone(records.find((record) => record.id === id) ?? null),
				},
			},
			callerIdentity: { authType: "user", userId: "user-a" },
		} as unknown as ServerContext;
	};
	const stored = () => [...stores.values()].flat();
	return { context, stored };
}
const tool = {
	toolId: "get_example",
	title: "Get example",
	inputSchema: { type: "object" },
} as never;
const ok = { content: [{ type: "text" as const, text: "ok" }] };

describe("durable gateway ledger", () => {
	it("settles an admitted call only once, including concurrent settlement", async () => {
		const { context } = setup();
		const admission = await admitGatewayCall({
			agent: context(),
			tool,
			args: {},
			annotations: { readOnlyHint: true },
		});
		await Promise.all([
			admission.settle({ status: "applied" }),
			admission.settle({ status: "applied" }),
		]);
		expect(
			await new GatewayAccountabilityAdapter(context()).list(),
		).toHaveLength(1);
	});
	it("stores only the argument hash", async () => {
		const { context, stored } = setup();
		await guardGatewayCall(
			{
				agent: context(),
				tool,
				args: { secret: "do-not-store" },
				annotations: { readOnlyHint: true },
			},
			async () => ok,
		);
		const rows = stored();
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).not.toContain("do-not-store");
		expect(rows[0]!.argsHash).toMatch(/\S/);
	});
	it("still refuses a call when the refusal cannot be stored", async () => {
		const { context } = setup();
		const agent = context();
		agent.apiClient.audit.appendChangeRecord = vi.fn(async () => {
			throw new Error("storage unavailable");
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const execute = vi.fn(async () => ok);
		const refused = await guardGatewayCall(
			{
				agent,
				tool,
				args: {},
				annotations: { destructiveHint: true },
				approval: {
					extra: {
						_meta: { "com.tedix/expectedAnnotations": { destructive: false } },
					},
				},
			},
			execute,
		);
		expect(refused.decision.verdict).toBe("deny");
		expect(refused.failure?.isError).toBe(true);
		expect(execute).not.toHaveBeenCalled();
	});
	it("counts a write that lands after its try timed out as stored", async () => {
		vi.useFakeTimers();
		const { context, stored } = setup();
		const agent = context();
		const append = agent.apiClient.audit.appendChangeRecord;
		let calls = 0;
		// A busy isolate holds the first append past its timer; the retry fails.
		agent.apiClient.audit.appendChangeRecord = (async (
			input: ChangeRecordInput,
		) => {
			calls++;
			if (calls === 1) {
				await new Promise((resolve) =>
					setTimeout(resolve, LEDGER_BACKGROUND_WRITE_TIMEOUT_MS + 1500),
				);
				return append(input);
			}
			throw new Error("storage unavailable");
		}) as typeof append;
		const background: Promise<unknown>[] = [];
		Object.assign(agent, {
			ctx: { waitUntil: (work: Promise<unknown>) => background.push(work) },
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const result = await guardGatewayCall(
			{ agent, tool, args: {}, annotations: { destructiveHint: false } },
			async () => ok,
		);
		expect(result.record.sequence).toBe(0);
		await vi.runAllTimersAsync();
		await Promise.all(background);
		expect(stored()).toHaveLength(1);
		expect(error).not.toHaveBeenCalled();
		expect(warn.mock.calls.join("\n")).toContain(
			"gateway_change_record_stored_after_retry",
		);
	});
	it("retries an edge refusal record in the background", async () => {
		vi.useFakeTimers();
		const { context, stored } = setup();
		const agent = context();
		const append = agent.apiClient.audit.appendChangeRecord;
		let calls = 0;
		agent.apiClient.audit.appendChangeRecord = (async (
			input: ChangeRecordInput,
		) => {
			if (++calls === 1) throw new Error("storage unavailable");
			return append(input);
		}) as typeof append;
		const background: Promise<unknown>[] = [];
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const record = await recordGatewayRefusal(
			{ agent, tool, annotations: undefined, args: {} },
			"edge_access",
			"forbidden",
			{ waitUntil: (work: Promise<unknown>) => background.push(work) },
		);
		expect(record.sequence).toBe(0);
		await vi.runAllTimersAsync();
		await Promise.all(background);
		expect(stored()).toEqual([expect.objectContaining({ id: record.id })]);
	});
});

// The shared contract suite, with the gateway ledger as the accountability
// adapter over a stand-in for the organization log store. The gateway has no memory adapter and its
// compliance adapter needs a live request, so those two come from the
// reference adapters: only the ledger case exercises gateway code.
describeGovernanceConformance("gateway ledger conformance", () => ({
	...createInMemoryAdapters(),
	accountability: new GatewayAccountabilityAdapter(setup().context()),
}));
