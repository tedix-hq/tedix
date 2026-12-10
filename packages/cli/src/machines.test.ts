import { expect, test } from "bun:test";
import { runMachinesCommand } from "./machines";
import type { NativeToolContext } from "./work";

const ORG = "22222222-2222-4222-8222-222222222222";
const CALL = "11111111-1111-4111-8111-111111111111";
const ENDPOINTS: Record<string, string> = {
	list_machines: "machines/list",
	list_machine_tool_calls: "machines/listToolCalls",
	read_machine_tool_call: "machines/readToolCall",
};

const listed = {
	from: "2026-12-09T12:00:00.000Z",
	until: "2026-12-10T12:00:00.000Z",
	calls: [
		{
			callId: CALL,
			machine: "Aaron's MacBook",
			tool: "run_command",
			input: { command: "git status\n\u001b[31mred" },
			status: "done",
			requestedBy: { type: "tedi", id: "tedi-1" },
			createdAt: "2026-12-10T11:00:00.000Z",
			resultChars: 12,
		},
	],
	nextCursor: { at: "2026-12-10T11:00:00.000Z", id: CALL },
};
const machines = {
	machines: [
		{
			machineName: "Aaron's MacBook",
			executors: ["codex", "claude"],
			lastSeenAt: "2026-12-10T11:59:00.000Z",
			cliVersion: "0.9.1",
			machineTools: ["read_file", "run_command"],
			online: true,
		},
		{
			machineName: "Old Mac",
			executors: [],
			lastSeenAt: "2026-12-01T08:00:00.000Z",
			cliVersion: null,
			machineTools: [],
			online: false,
		},
	],
};
const read = {
	callId: CALL,
	machine: "Aaron's MacBook",
	tool: "run_command",
	status: "failed",
	error: "exit 1",
	result: "line one\nline two",
	createdAt: "2026-12-10T11:00:00.000Z",
	queueWaitMs: 40,
	finishedAt: "2026-12-10T11:00:02.000Z",
};

function fixture(positionals: string[], opts: { json?: boolean } = {}) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const freshness = {
		source: "orpc",
		sourceRef: "machines",
		sourceHash: "h",
		syncedAt: "2026-12-10T12:00:00.000Z",
	};
	let current = "";
	const descriptor = (endpoint: string) => ({
		name: `tedix__${endpoint}`,
		endpoint,
		toolRowId: `row-${endpoint}`,
		eligible: true,
		authorized: true,
		schemaFreshness: freshness,
	});
	const client = {
		getTimeoutMs: () => 10000,
		callToolWithDestructiveApproval: async () => {
			throw new Error("Unexpected approval");
		},
		callTool: async (name: string, input: Record<string, unknown>) => {
			calls.push({ name, input });
			if (name === "get_info")
				return {
					nativeContext: {
						version: 1,
						surface: "mcp-gateway",
						appId: "app",
						appSlug: "tedix",
						organizationId: ORG,
						actor: { authType: "apiKey" },
						nativeTransportAvailable: true,
					},
					nativeCatalog: {
						status: "usable",
						search: descriptor("catalog/search"),
						describe: descriptor("catalog/describe"),
					},
				};
			if (name === "configured_search" || name === "tedix__catalog/search") {
				current = String(input.query);
				return {
					results: [
						{
							callable: `machines.${current}`,
							native: descriptor(ENDPOINTS[current]!),
							outputSchema: { type: "object" },
							authorized: true,
						},
					],
				};
			}
			if (name === "configured_describe" || name === "tedix__catalog/describe")
				return {
					callable: input.callable,
					authorized: true,
					native: descriptor(ENDPOINTS[current]!),
					schemaFreshness: freshness,
					parameters: { type: "object", properties: {} },
					outputSchema: { type: "object" },
				};
			if (name === "tedix__machines/list") return machines;
			if (name === "tedix__machines/listToolCalls") return listed;
			if (name === "tedix__machines/readToolCall") return read;
			throw new Error(`Unexpected tool ${name}`);
		},
	} as NativeToolContext["client"];
	return {
		calls,
		ctx: {
			client,
			json: opts.json ?? false,
			positionals,
			workspace: "fixture",
			mcpUrl: "https://mcp.tedix.test/mcp",
			limit: 5,
		},
	};
}

async function capture<T>(run: () => Promise<T>) {
	const out: string[] = [];
	const prior = { log: console.log };
	console.log = (text: string) => out.push(text);
	try {
		return { code: await run(), out };
	} finally {
		Object.assign(console, prior);
	}
}

test("calls lists recent calls one per line, call prints one in full, --json prints the response", async () => {
	const list = fixture(["calls", "Aaron's MacBook"]);
	const listing = await capture(() => runMachinesCommand(list.ctx));
	expect(listing.code).toBe(0);
	expect(list.calls.at(-1)).toEqual({
		name: "tedix__machines/listToolCalls",
		input: {
			machine: "Aaron's MacBook",
			writesOnly: false,
			order: "newest",
			limit: 5,
		},
	});
	expect(listing.out).toEqual([
		`1 calls from ${listed.from} to ${listed.until} (more available; continue with --cursor)`,
		`${CALL}  2026-12-10T11:00:00.000Z  done  Aaron's MacBook  run_command  git status red`,
		`next: --cursor 2026-12-10T11:00:00.000Z,${CALL}`,
	]);

	const one = fixture(["call", CALL]);
	const reading = await capture(() => runMachinesCommand(one.ctx));
	expect(reading.code).toBe(0);
	expect(one.calls.at(-1)?.input).toEqual({ callId: CALL });
	expect(reading.out).toEqual([
		`${CALL}  failed  Aaron's MacBook  run_command`,
		"  created: 2026-12-10T11:00:00.000Z",
		"  queue wait: 40 ms",
		"  finished: 2026-12-10T11:00:02.000Z",
		"  error: exit 1",
		"  result:",
		"    line one",
		"    line two",
	]);

	const json = await capture(() =>
		runMachinesCommand(fixture(["call", CALL], { json: true }).ctx),
	);
	expect(JSON.parse(json.out.join("\n"))).toEqual(read);
});

test("list prints each machine's state, agents, tools, version and last seen; --json prints the response", async () => {
	const list = fixture(["list"]);
	const listing = await capture(() => runMachinesCommand(list.ctx));
	expect(listing.code).toBe(0);
	expect(list.calls.at(-1)).toEqual({
		name: "tedix__machines/list",
		input: {},
	});
	expect(listing.out).toEqual([
		"Aaron's MacBook  online",
		"  agents: codex, claude",
		"  machine tools: read_file, run_command",
		"  CLI version: 0.9.1",
		"  last seen: 2026-12-10T11:59:00.000Z",
		"Old Mac  offline",
		"  agents: none",
		"  machine tools: none",
		"  CLI version: unknown",
		"  last seen: 2026-12-01T08:00:00.000Z",
	]);

	const json = await capture(() =>
		runMachinesCommand(fixture(["list"], { json: true }).ctx),
	);
	expect(JSON.parse(json.out.join("\n"))).toEqual(machines);
});
