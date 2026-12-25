import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { CALLER_TRUST_HEADER } from "@tedix/mcp-shared/auth/caller-trust";
import { tool } from "ai";
import { z } from "zod";
import {
	facetWorkflowTurnProbe,
	MCP_FACET_TURN_INPUT,
	mcpFacetTurnProbe,
	memoryStorage,
	tediDo,
} from "../test/tedi-do";
import { createComputerRepoTools } from "./computer-repo-tools";
import {
	repositoryModeForMetadata,
	settledDelegatedReply,
} from "./runtime-tool-guidance";

const nativeRequirement = {
	surface: "native",
	requiredCapabilities: [],
	fallbackSurface: "workstation",
	prohibitedSurfaces: [],
	satisfiable: true,
	reason:
		"the operator explicitly selected the Agent-runtime delegation surface",
};
assert.equal(
	repositoryModeForMetadata({
		delegationWorkOrder: {
			executionRequirement: {
				...nativeRequirement,
				requiredCapabilities: ["repository_edit"],
			},
		},
	}),
	"checkout",
);
assert.equal(
	repositoryModeForMetadata({ executionSurface: "workstation" }),
	"checkout",
);
for (const metadata of [
	{ userText: "Write code, commit and push", slug: "cto" },
	{
		requiredProofKind: "terminal_execution",
		executionRequirement: nativeRequirement,
	},
	{
		delegationWorkOrder: {
			executionRequirement: {
				...nativeRequirement,
				requiredCapabilities: ["repository_read"],
			},
		},
	},
	{
		requiredProofKind: "code",
		executionRequirement: {
			...nativeRequirement,
			prohibitedSurfaces: ["workstation"],
		},
	},
	{
		requiredProofKind: "code",
		executionRequirement: { prohibitedSurfaces: "invalid" },
	},
])
	assert.equal(repositoryModeForMetadata(metadata), undefined);

assert.equal(
	settledDelegatedReply(
		"Now I have enough information to answer.\n\n<final_answer>The company qualifies for the exemption.</final_answer>\n\nSources:\n- Memory search",
	),
	"The company qualifies for the exemption.",
);
assert.equal(
	settledDelegatedReply("An ordinary answer without report markers."),
	"An ordinary answer without report markers.",
	"an unmarked answer must never be discarded",
);
// Verify that the inject request carries the checkout choice through to turn preparation.
{
	const dispatched: Array<Record<string, unknown>> = [];
	const agent = tediDo({
		name: "isolate-acme",
		state: { tediId: "tedi-1", orgId: "org-1", slug: "acme" },
		ctx: { storage: memoryStorage() },
		sessionRepo: { findTurnByIdempotencyKey: () => null },
		async ensureIdentity() {},
		async schedule() {
			return { id: "watchdog" };
		},
		async runWorkflow(_name: string, params: Record<string, unknown>) {
			dispatched.push(params);
		},
		async getPlatformClient() {
			return { recordRuntimeEvent: async () => {} };
		},
	});
	for (const [operation, metadata] of [
		{
			requiredProofKind: "code",
			executionSurface: "native",
			executionRequirement: nativeRequirement,
		},
		{},
	].entries()) {
		await agent.onRequest(
			new Request("https://do.internal/__internal/inject", {
				method: "POST",
				headers: {
					"X-Service-Binding": "true",
					[CALLER_TRUST_HEADER]: "member",
				},
				body: JSON.stringify({
					text: "fix the bug",
					client_request_id: `req-${operation}`,
					async: true,
					metadata,
				}),
			}),
		);
	}
	const workflow = facetWorkflowTurnProbe();
	for (const params of dispatched) await workflow.run(params);
	assert.deepEqual(
		workflow.prepared.map((input) => input.repositoryMode),
		["checkout", undefined],
	);
}

// All three modes use the same tool definitions so losing a mode restriction
// or mutating the shared fixture is visible in the model-facing turn.
const action = async () => ({ ok: true });
const scratchTools = createComputerRepoTools({
	load: action,
	clone: action,
	git: action,
	commit: action,
});
const exec = tool({
	description: "Governed native exec",
	inputSchema: z.object({ command: z.string() }),
	needsApproval: true,
	execute: action,
});
const agent = mcpFacetTurnProbe({
	fields: {
		workspaceAiTools: () => ({
			...scratchTools,
			exec,
			open_computer: {},
			code_search: {},
			tedix_mcp_code: {},
		}),
	},
});

const checkout = await agent.prepareMcpFacetTurn({
	...MCP_FACET_TURN_INPUT,
	repositoryMode: "checkout",
});
assert.match(checkout.system, /open_computer\(\{ repository: true \}\)/);
assert.doesNotMatch(checkout.system, /repo_commit/);
assert.equal(checkout.tools.exec, exec, "retain the original approval gate");
for (const name of [
	...Object.keys(scratchTools),
	"list_work_approval_inbox",
	"decide_work_approval",
])
	assert.equal(checkout.tools[name], undefined);

const delegatedCheckout = await agent.prepareMcpFacetTurn({
	...MCP_FACET_TURN_INPUT,
	repositoryMode: "checkout",
	workItemId: "work-1",
	homeRunId: "home-1",
	authorityMode: "enforce",
	authorityEnvelope: {
		version: "earned-delegation.v1",
		grantId: "grant",
		grantRevision: 1,
		decisionId: "decision",
		activityId: "coding",
		activityVersion: 1,
		taskFamily: "coding",
		riskLevel: "medium",
		environment: "production",
		allowedToolIds: ["exec", "repo_load"],
		expiresAt: null,
	},
});
assert.deepEqual(
	Object.keys(delegatedCheckout.tools),
	["exec"],
	"an authority envelope cannot restore scratch tools or grant extra native tools",
);

const research = await agent.prepareMcpFacetTurn({
	...MCP_FACET_TURN_INPUT,
	repositoryMode: repositoryModeForMetadata({
		delegationWorkOrder: { executionRequirement: nativeRequirement },
	}),
	workItemId: "work-1",
	homeRunId: "home-1",
});
assert.match(research.system, /Use the granted source-reading tools/);
assert.match(research.system, /do not call assigned-work lifecycle tools/);
assert.ok(research.tools.tedix_mcp_code);
for (const name of ["open_computer", "exec", "code_search"])
	assert.equal(research.tools[name], undefined);

const ordinary = await agent.prepareMcpFacetTurn(MCP_FACET_TURN_INPUT);
assert.match(ordinary.system, /approval-gated repo_commit/);
assert.equal(ordinary.tools.repo_load, scratchTools.repo_load);
