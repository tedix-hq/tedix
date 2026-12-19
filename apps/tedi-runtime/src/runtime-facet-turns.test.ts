import assert from "node:assert/strict";
import { tool } from "ai";
import { z } from "zod";
import {
	MCP_FACET_TURN_INPUT,
	mcpFacetTurnProbe,
	tediDo,
} from "../test/tedi-do";
import { supervisedDelegationToolSet } from "./delegation-authority";
import { selectRepositoryToolSurface } from "./runtime-tool-guidance";

const offered = {
	tedix_mcp_code: tool({
		inputSchema: z.object({}),
		execute: async () => "source",
	}),
	browser_markdown: tool({
		inputSchema: z.object({}),
		execute: async () => "page",
	}),
	read: tool({ inputSchema: z.object({}), execute: async () => "file" }),
	exec: tool({ inputSchema: z.object({}), execute: async () => "shell" }),
	delete: tool({ inputSchema: z.object({}), execute: async () => "deleted" }),
};
const agent = mcpFacetTurnProbe({
	fields: {
		// This probe supplies native tools and has no MCP identity.
		state: { slug: "reader", systemPrompt: "SYSTEM" },
		workspaceAiTools: () => offered,
	},
});
const input = {
	...MCP_FACET_TURN_INPUT,
	workItemId: "work-1",
	homeRunId: "home-1",
	executionSurface: "native",
	repositoryMode: "research",
	toolsOnly: true,
};
const prepared = await agent.prepareMcpFacetTurn(input);
const consultation = mcpFacetTurnProbe({
	fields: {
		computerEnvironment() {
			throw new Error("consultation must not inspect a repository checkout");
		},
	},
});
await consultation.prepareMcpFacetTurn({
	...input,
	userMessage:
		"Consult on supported skill ownership routes using supplied excerpts only. No repository research is needed.",
	capabilityPlan: {
		version: "delegation-capabilities.v1",
		requiredCapabilities: [],
		allowedToolIds: [],
		missingCapabilities: [],
		urls: [],
		outputIds: [],
	},
});
assert.deepEqual(
	Object.keys(prepared.tools).filter((name) => !name.includes("machine")),
	Object.keys(
		supervisedDelegationToolSet(
			selectRepositoryToolSurface(offered, "research"),
			true,
		),
	),
);
assert.ok(prepared.tools.tedix_mcp_code);

{
	const probe = mcpFacetTurnProbe({
		mcpRuntime: {
			getSystemInstructions({ includeGuidance }: { includeGuidance: boolean }) {
				return includeGuidance
					? "MCP contract\n\nFull catalog"
					: "MCP contract";
			},
		},
		fields: {
			async cognitiveAddenda(
				_session: string,
				message: string,
				...args: unknown[]
			) {
				return `${args[4] === "maintenance" ? "Scheduled recall" : "Ordinary recall"}: ${message}`;
			},
		},
	});
	const scheduled = {
		...MCP_FACET_TURN_INPUT,
		trustedInstructionOrigin: "cron",
	};
	const first = await probe.prepareMcpFacetTurn(scheduled);
	const second = await probe.prepareMcpFacetTurn({
		...scheduled,
		conversationId: "another-conversation",
		userMessage: "different task",
	});
	assert.ok(first.stableSystemPrefix);
	assert.equal(first.stableSystemPrefix, second.stableSystemPrefix);
	assert.ok(first.system.startsWith(first.stableSystemPrefix));
	assert.ok(second.system.startsWith(first.stableSystemPrefix));
	assert.match(first.system, /Scheduled recall: hello/);
	assert.match(second.system, /Scheduled recall: different task/);
	assert.doesNotMatch(first.system, /Full catalog/);
	assert.equal(typeof first.tools.tedix_mcp_code?.execute, "function");

	const ordinary = await probe.prepareMcpFacetTurn(MCP_FACET_TURN_INPUT);
	assert.match(ordinary.system, /Full catalog/);
	assert.match(ordinary.system, /Ordinary recall: hello/);
}

{
	const historicalId = "11111111-1111-4111-8111-111111111111";
	const named = Array.from(
		{ length: 101 },
		(_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`,
	);
	let historyReads = 0;
	const refreshes: string[][] = [];
	const probe = mcpFacetTurnProbe({
		platform: {
			async memorySearch() {
				return { results: [] };
			},
			async getTurnMemory(references: string[]) {
				refreshes.push(references);
				return {
					tasks: [],
					preferences: [],
					unresolvedReferences: [],
					truncated: false,
				};
			},
		},
		fields: {
			cognitiveAddenda: tediDo().cognitiveAddenda,
			async ensureBrainDigestLoaded() {},
			messagesForSession() {
				historyReads++;
				return [{ content: historicalId }];
			},
			async directivesPromptAddendum() {
				return "";
			},
			async skillGuidanceAddendum() {
				return "";
			},
			async retrievedSkillsAddendum() {
				return "";
			},
		},
	});
	const fresh = await probe.prepareMcpFacetTurn({
		...MCP_FACET_TURN_INPUT,
		freshHistory: true,
		userMessage: named.join(" "),
	});
	assert.match(fresh.system, /"truncated":true/);
	assert.equal(historyReads, 0);
	await probe.prepareMcpFacetTurn(MCP_FACET_TURN_INPUT);
	assert.equal(historyReads, 1);
	assert.deepEqual(refreshes, [named.slice(0, 100), [historicalId]]);
}

await assert.rejects(
	mcpFacetTurnProbe({
		fields: {
			state: { slug: "reader" },
			async getMcpRuntime() {
				throw new Error("supervised turn must not use the shared runtime");
			},
		},
	}).prepareMcpFacetTurn({
		...input,
		capabilityPlan: {
			version: "delegation-capabilities.v1",
			requiredCapabilities: ["source.read"],
			allowedToolIds: ["source.read"],
			missingCapabilities: [],
			urls: [],
			outputIds: [],
		},
	}),
	/Delegation preflight failed: child MCP credential unavailable/,
);

// Direct personal requests cannot reuse or overwrite a concurrent scheduled
// turn's MCP binding. A cold request failure must not borrow that shared client.
let sharedClientLookups = 0;
const requestIsolation = mcpFacetTurnProbe({
	fields: {
		async getMcpRuntime() {
			sharedClientLookups++;
			return null;
		},
	},
});
await requestIsolation.prepareMcpFacetTurn({
	...MCP_FACET_TURN_INPUT,
	toolsOnly: true,
});
assert.equal(sharedClientLookups, 1);
await requestIsolation.prepareMcpFacetTurn({
	...MCP_FACET_TURN_INPUT,
	personalRequest: true,
	toolsOnly: true,
});
assert.equal(
	sharedClientLookups,
	1,
	"personal request must not use the scheduled MCP client",
);

// Reproduce a healthy server-list response that takes longer than the
// 250 ms cold-start guard. No capability plan forces a separate preflight.
let listed = false;
const slowChild = mcpFacetTurnProbe({
	fields: {
		env: {
			API_URL: "https://api.example.test",
			API_SERVICE: {
				async fetch(request: Request) {
					assert.equal(
						new URL(request.url).pathname,
						"/rpc/mcpCredentials/listServers",
					);
					assert.equal(request.headers.get("X-Tedix-Tedi-Id"), "tedi-1");
					await new Promise((resolve) => setTimeout(resolve, 300));
					listed = true;
					return Response.json({ json: { servers: [] } });
				},
			},
		},
		async getMcpRuntime() {
			throw new Error("supervised turn must use its own runtime");
		},
	},
});
await slowChild.prepareMcpFacetTurn(input);
assert.ok(listed, "supervised setup waits for the child's MCP inventory");

const personalReadGuidance = /google_gmail_tedix\.search_threads/;
for (const request of [
	{ personalRequest: true },
	{ homeRunId: "home-1", workItemId: "work-1" },
]) {
	const turn = await agent.prepareMcpFacetTurn({
		...MCP_FACET_TURN_INPUT,
		...request,
	});
	assert.match(turn.system, personalReadGuidance);
	assert.match(turn.system, /google_calendar_tedix\.list_events/);
	assert.match(turn.system, /gateway verifies the requester and account owner/);
}
const background = await agent.prepareMcpFacetTurn(MCP_FACET_TURN_INPUT);
assert.doesNotMatch(background.system, personalReadGuidance);

// A chat with both tool families gets the guidance in its assembled prompt.
assert.ok(background.tools.run_machine_command);
assert.ok(background.tools.start_agent_run);
assert.match(
	background.system,
	/small change in a few files with a quick check/,
);
assert.match(background.system, /read, edit and run commands yourself/);
assert.match(
	background.system,
	/Start a Codex or Claude run with start_agent_run/,
);
assert.match(background.system, /many steps or a long test run/);
assert.match(background.system, /do not list machines repeatedly/);
assert.match(
	background.system,
	/read_machine_tool_result instead of requesting the operation again/,
);
assert.match(background.system, /close each workspace once/);

const stewardTarget = {
	id: "22222222-2222-4222-8222-222222222222",
	expectedWorkItemVersion: 2,
	repositoryTargetId: "fixture-repo",
};
const stewardPlan = {
	version: "delegation-capabilities.v1" as const,
	requiredCapabilities: [],
	missingCapabilities: [],
	urls: [],
	outputIds: [],
	allowedToolIds: ["read_steward_work", "complete_steward_work"],
	stewardCloseoutTargets: [stewardTarget],
};
const stewardPrepared = await agent.prepareMcpFacetTurn({
	...input,
	capabilityPlan: stewardPlan,
});
assert.deepEqual(Object.keys(stewardPrepared.tools).sort(), [
	"complete_steward_work",
	"read_steward_work",
]);
await assert.rejects(
	agent.prepareMcpFacetTurn({
		...input,
		capabilityPlan: { ...stewardPlan, stewardCloseoutTargets: undefined },
	}),
	/capability tool unavailable/,
);
const readOnlySteward = await agent.prepareMcpFacetTurn({
	...input,
	capabilityPlan: { ...stewardPlan, allowedToolIds: ["read_steward_work"] },
});
assert.deepEqual(Object.keys(readOnlySteward.tools), ["read_steward_work"]);
