import { APPLIED_HIGH_RISK_WRITE } from "@tedix/api-contract/utils/codemode-execution-receipt";
import { describe, expect, it, vi } from "vite-plus/test";
import { MCP_NATIVE_CATALOG_META_KEY } from "@tedix/api-contract/schemas/mcp-native-transport";
import { TedixMcpRuntime } from "./runtime";
import type { McpToolInfo } from "./types";

function searchTool(
	name = "search_native_tools",
): Pick<McpToolInfo, "name" | "meta"> {
	return {
		name,
		meta: {
			[MCP_NATIVE_CATALOG_META_KEY]: {
				version: 1,
				bootstrapTool: "get_info",
				endpoint: "catalog/search",
			},
		},
	};
}

type Call = {
	server: string;
	name: string;
	args: Record<string, unknown>;
	options: { signal?: AbortSignal; onTaskInputRequired?: unknown };
};

function fixture(
	reply: (call: Call) => unknown | Promise<unknown>,
	tools: Pick<McpToolInfo, "name" | "meta">[] = [
		{ name: "code" },
		searchTool(),
	],
) {
	const calls: Call[] = [];
	const events: Array<{
		idSuffix: string;
		sequence: number;
		kind: string;
		payload: Record<string, unknown>;
	}> = [];
	const runtime = new TedixMcpRuntime({
		manager: {
			listConnections: () => [
				{ serverId: "tedix-unified" },
				{ serverId: "fictional-unified" },
			],
			listTools: () => tools,
			callTool: async (
				server: string,
				name: string,
				args: Record<string, unknown>,
				options: Call["options"],
			) => {
				const call = { server, name, args, options };
				calls.push(call);
				return reply(call);
			},
		} as never,
		platform: {
			listServers: async () => [],
			resolveCredentials: async () => ({ headers: {} }),
			recordToolEvent: async (event) => {
				events.push(event);
			},
		},
	});
	runtime.ensureSynced = async () => {};
	const search = (args: Record<string, unknown> = { query: "read records" }) =>
		runtime.executeTool("tedix_mcp_search_tools", args, {
			binding: { conversationId: "conversation", runId: "run" },
			resultAudience: "machine",
		});
	return { runtime, calls, events, search };
}

describe("native runtime tool search", () => {
	it("keeps read-only annotations when describing through Code Mode", async () => {
		const f = fixture(
			({ args }) => {
				const full = String(args.code).includes('"detail":"full"');
				const row = {
					callable: "github_demo.get_commit",
					...(full ? { annotations: { readOnlyHint: true } } : {}),
				};
				return { structuredContent: { results: [row] }, content: [] };
			},
			[{ name: "code" }],
		);
		expect(
			await f.search({
				query: "github_demo.get_commit",
				includeParameters: true,
			}),
		).toMatchObject({
			results: [{ annotations: { readOnlyHint: true } }],
		});
	});

	it("rechecks authorization at dispatch after a previously permitted search", async () => {
		let authorized = true;
		const f = fixture(() =>
			authorized
				? { structuredContent: { results: [] }, content: [] }
				: {
						isError: true,
						content: [{ type: "text", text: "Permission revoked" }],
					},
		);
		await f.search();
		authorized = false;
		await expect(f.search()).rejects.toThrow("Permission revoked");
		expect(f.calls.map(({ name }) => name)).toEqual([
			"search_native_tools",
			"search_native_tools",
		]);
		expect(f.events.at(-1)?.kind).toBe("tool.failed");
	});

	it("keeps every tool record when a restart replaces the runtime mid-turn", async () => {
		const reply = () => ({ structuredContent: { results: [] }, content: [] });
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 1));
		try {
			const before = fixture(reply);
			await before.search();
			await before.search();
			clock.mockReturnValue(Date.UTC(2026, 11, 1) + 1);
			const after = fixture(reply);
			await after.search();
			const events = [...before.events, ...after.events];
			expect(events).toHaveLength(6);
			// The ledger drops a repeated id without an error.
			expect(new Set(events.map(({ idSuffix }) => idSuffix)).size).toBe(6);
			const order = events.map(({ sequence }) => sequence);
			expect(order).toEqual([...order].sort((a, b) => a - b));
		} finally {
			clock.mockRestore();
		}
	});
});

it("records a completed inner write even if the outer Code Mode call fails", async () => {
	const { runtime, events } = fixture(() => ({
		isError: true,
		content: [{ type: "text", text: "Failed to write the guide" }],
		_meta: { [APPLIED_HIGH_RISK_WRITE]: true },
	}));
	await expect(
		runtime.executeTool(
			"tedix_mcp_code",
			{ code: "async () => {}" },
			{
				binding: { conversationId: "conversation", runId: "run" },
			},
		),
	).rejects.toThrow("Failed to write the guide");
	expect(events.at(-1)).toMatchObject({
		kind: "tool.failed",
		payload: { appliedHighRiskWrite: true },
	});
});

it("names the personal accounts the gateway used, never ones a tool result claims", async () => {
	const receipt = (scope: string) => ({
		"com.tedix/receipt": {
			executionId: "e1",
			credentials: [
				{ call: 0, credential: { scope, providerId: "google-gmail" } },
			],
		},
	});
	const used = async (scope: string) => {
		const accounts: string[][] = [];
		const { runtime } = fixture(() => ({
			content: [{ type: "text", text: "{}" }],
			structuredContent: { result: receipt("personal") },
			_meta: receipt(scope),
		}));
		await runtime.executeTool(
			"tedix_mcp_call_tool",
			{ callable: "gmail.search_threads", args: {} },
			{ onPersonalAccounts: (ids) => accounts.push(ids) },
		);
		return accounts;
	};
	expect(await used("personal")).toEqual([["google-gmail"]]);
	expect(await used("organization")).toEqual([]);
});
