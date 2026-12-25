import "../test/mocked-core-store";
import assert from "node:assert/strict";
import {
	MCP_FACET_TURN_INPUT,
	mcpFacetTurnProbe,
	tediDo,
} from "../test/tedi-do";

const agent = mcpFacetTurnProbe({
	fields: {
		// This probe supplies native tools and has no MCP identity.
		state: { slug: "reader", systemPrompt: "SYSTEM" },
		workspaceAiTools: () => ({
			tedix_mcp_code: {},
			open_computer: {},
			exec: {},
		}),
		computerEnvironment() {
			throw new Error("consultation must not inspect a repository checkout");
		},
		async getMcpRuntime() {
			throw new Error("isolated turn must not use the shared runtime");
		},
	},
});
const delegated = {
	...MCP_FACET_TURN_INPUT,
	workItemId: "work-1",
	homeRunId: "home-1",
	executionSurface: "native",
	repositoryMode: "research",
} as const;
const toolsOnly = { ...delegated, toolsOnly: true };
const emptyPlan = {
	version: "delegation-capabilities.v1" as const,
	requiredCapabilities: [],
	allowedToolIds: [],
	missingCapabilities: [],
	urls: [],
	outputIds: [],
};

const research = await agent.prepareMcpFacetTurn(toolsOnly);
assert.ok(research.tools.tedix_mcp_code);
assert.equal(research.tools.exec, undefined);
assert.equal(research.tools.open_computer, undefined);

await agent.prepareMcpFacetTurn({ ...toolsOnly, capabilityPlan: emptyPlan });
await assert.rejects(
	agent.prepareMcpFacetTurn({
		...toolsOnly,
		capabilityPlan: {
			...emptyPlan,
			requiredCapabilities: ["source.read"],
			allowedToolIds: ["source.read"],
		},
	}),
	/Delegation preflight failed: child MCP credential unavailable/,
);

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
	for (const [turn, message] of [
		[first, "hello"],
		[second, "different task"],
	] as const) {
		assert.ok(turn.system.startsWith(first.stableSystemPrefix));
		assert.ok(
			turn.system
				.slice(first.stableSystemPrefix.length)
				.includes(`Scheduled recall: ${message}`),
		);
	}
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
	assert.deepEqual(refreshes, [named.slice(0, 100), [historicalId]]);
}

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
	trustedInstructionOrigin: "cron",
});
assert.equal(sharedClientLookups, 1);
const personal = await requestIsolation.prepareMcpFacetTurn({
	...MCP_FACET_TURN_INPUT,
	personalRequest: true,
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
await slowChild.prepareMcpFacetTurn(toolsOnly);
assert.ok(listed, "supervised setup waits for the child's MCP inventory");

const personalReadGuidance = /google_gmail_tedix\.search_threads/;
assert.match(personal.system, personalReadGuidance);
assert.match(
	(await agent.prepareMcpFacetTurn(delegated)).system,
	personalReadGuidance,
);
const background =
	await requestIsolation.prepareMcpFacetTurn(MCP_FACET_TURN_INPUT);
assert.doesNotMatch(background.system, personalReadGuidance);

// A chat with both tool families gets the guidance in its assembled prompt.
assert.ok(background.tools.run_machine_command);
assert.ok(background.tools.start_agent_run);
assert.match(
	background.system,
	/Start a Codex or Claude run with start_agent_run/,
);

const stewardPlan = {
	...emptyPlan,
	allowedToolIds: ["read_steward_work", "complete_steward_work"],
	stewardCloseoutTargets: [
		{
			id: "22222222-2222-4222-8222-222222222222",
			expectedWorkItemVersion: 2,
			repositoryTargetId: "fixture-repo",
		},
	],
};
const stewardPrepared = await agent.prepareMcpFacetTurn({
	...toolsOnly,
	capabilityPlan: stewardPlan,
});
assert.deepEqual(Object.keys(stewardPrepared.tools).sort(), [
	"complete_steward_work",
	"read_steward_work",
]);
await assert.rejects(
	agent.prepareMcpFacetTurn({
		...toolsOnly,
		capabilityPlan: { ...stewardPlan, stewardCloseoutTargets: undefined },
	}),
	/capability tool unavailable/,
);
const readOnlySteward = await agent.prepareMcpFacetTurn({
	...toolsOnly,
	capabilityPlan: { ...stewardPlan, allowedToolIds: ["read_steward_work"] },
});
assert.deepEqual(Object.keys(readOnlySteward.tools), ["read_steward_work"]);
