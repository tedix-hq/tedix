import { expect, test } from "bun:test";
import { runRulesCommand } from "./rules";
import type { NativeToolContext } from "./work";

const ORG = "22222222-2222-4222-8222-222222222222";
const RULE = "11111111-1111-4111-8111-111111111111";
const ENDPOINTS: Record<string, string> = {
	list_rules: "rules/list",
	get_rule: "rules/get",
};

const rule = {
	id: RULE,
	text: "Run the focused test\nbefore pushing.\u001b[31m",
	scope: "organization",
	ownerUserId: null,
	origin: "written",
	state: "pending",
	reviewStatus: "needs_review",
	revision: 2,
	reason: "A push broke main",
	source: null,
	createdAt: "2026-12-09T10:00:00.000Z",
	updatedAt: "2026-12-10T10:00:00.000Z",
	history: [
		{
			revision: 1,
			text: "Test before pushing.",
			writtenAt: "2026-12-09T10:00:00.000Z",
		},
	],
};
const page = { rules: [rule], nextOffset: 50 };

function fixture(
	positionals: string[],
	opts: {
		json?: boolean;
		limit?: number;
		offset?: string;
		denied?: Record<string, unknown>;
	} = {},
) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const freshness = {
		source: "orpc",
		sourceRef: "rules",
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
							callable: `rules.${current}`,
							native: descriptor(ENDPOINTS[current]!),
							outputSchema: { type: "object" },
							...(opts.denied ?? { authorized: true }),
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
			if (name === "tedix__rules/list") return page;
			if (name === "tedix__rules/get") return rule;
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
			...(opts.limit ? { limit: opts.limit } : {}),
			...(opts.offset ? { offset: opts.offset } : {}),
		},
	};
}

async function capture<T>(run: () => Promise<T>) {
	const out: string[] = [];
	const err: string[] = [];
	const prior = { log: console.log, error: console.error };
	console.log = (text: string) => out.push(text);
	console.error = (text: string) => err.push(text);
	try {
		return { code: await run(), out, err };
	} finally {
		Object.assign(console, prior);
	}
}

test("list prints one rule per line with the next offset, --json prints the page", async () => {
	const list = fixture(["list"], { limit: 1, offset: "0" });
	const listing = await capture(() => runRulesCommand(list.ctx));
	expect(listing.code).toBe(0);
	expect(list.calls.at(-1)).toEqual({
		name: "tedix__rules/list",
		input: { limit: 1, offset: 0 },
	});
	expect(listing.out).toEqual([
		"1 rules (more available; continue with --offset)",
		`${RULE}  pending  written  organization  r2  Run the focused test before pushing.`,
		"next: --offset 50",
	]);

	const json = await capture(() =>
		runRulesCommand(fixture(["list"], { json: true }).ctx),
	);
	expect(JSON.parse(json.out.join("\n"))).toEqual(page);
});

test("get prints the rule with its history, --json prints the rule fields", async () => {
	const one = fixture(["get", RULE]);
	const reading = await capture(() => runRulesCommand(one.ctx));
	expect(reading.code).toBe(0);
	expect(one.calls.at(-1)?.input).toEqual({ ruleId: RULE });
	expect(reading.out).toEqual([
		`${RULE}  pending  written  organization  r2`,
		"  review: needs_review",
		"  created: 2026-12-09T10:00:00.000Z",
		"  updated: 2026-12-10T10:00:00.000Z",
		"  reason: A push broke main",
		"  text:",
		"    Run the focused test",
		"    before pushing.",
		"  history:",
		"    r1  2026-12-09T10:00:00.000Z",
		"      Test before pushing.",
	]);

	const json = await capture(() =>
		runRulesCommand(fixture(["get", RULE], { json: true }).ctx),
	);
	expect(JSON.parse(json.out.join("\n"))).toEqual(rule);
});

test("a login without mcp:memory gets a clear refusal and no data call", async () => {
	const { ctx, calls } = fixture(["list"], {
		denied: {
			authorized: false,
			requiredScopes: ["mcp:memory"],
			missingScopes: ["mcp:memory"],
		},
	});
	const result = await capture(() => runRulesCommand(ctx));
	expect(result.code).toBe(2);
	expect(result.out).toEqual([]);
	const text = result.err.join("\n");
	expect(text).toContain(
		"Permission denied: tedix rules list needs mcp:memory",
	);
	expect(text).toContain("tedix login --workspace fixture");
	expect(calls.some((call) => call.name === "tedix__rules/list")).toBe(false);
});
