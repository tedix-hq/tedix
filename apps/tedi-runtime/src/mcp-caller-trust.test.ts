import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { CALLER_TRUST_HEADER } from "@tedix/mcp-shared/auth/caller-trust";
import {
	facetWorkflowTurnProbe,
	MCP_FACET_TURN_INPUT,
	mcpFacetTurnProbe,
	memoryStorage,
	nativeToolMarkers,
	tediDo,
} from "../test/tedi-do";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";
import { callerTrustTierForDirectMcpAuth } from "./mcp-caller-trust";

// --- a direct (non-gateway) /mcp caller's tier from its authentication ---
assert.equal(callerTrustTierForDirectMcpAuth(undefined), "foreign");
assert.equal(
	callerTrustTierForDirectMcpAuth({
		authenticated: false,
		authMethod: "none",
		scopes: [],
	}),
	"foreign",
);
assert.equal(
	callerTrustTierForDirectMcpAuth({
		authenticated: true,
		authMethod: "jwt",
		tediId: "tedi-1",
		scopes: ["tedi:admin"],
	}),
	"tedi",
);
assert.equal(
	callerTrustTierForDirectMcpAuth({
		authenticated: true,
		authMethod: "jwt",
		tediId: "tedi-1",
		scopes: ["platform:admin"],
	}),
	"member",
);
assert.equal(
	callerTrustTierForDirectMcpAuth({
		authenticated: true,
		authMethod: "api-key",
		scopes: [],
	}),
	"member",
);

// --- prepareMcpFacetTurn: untrusted keeps read_skill only + the addendum ---
{
	const probe = mcpFacetTurnProbe({
		fields: { skillReadTool: () => ({ read_skill: {} }) },
	});
	const trusted = await probe.prepareMcpFacetTurn(MCP_FACET_TURN_INPUT);
	assert.ok("workspaceAiTools" in trusted.tools);
	assert.doesNotMatch(trusted.system, /Unverified Sender/);

	const untrusted = await probe.prepareMcpFacetTurn({
		...MCP_FACET_TURN_INPUT,
		trust: "untrusted",
	});
	assert.deepEqual(Object.keys(untrusted.tools), ["read_skill"]);
	assert.match(untrusted.system, /## Unverified Sender/);
}

// --- the durable workflow turn maps the tier onto the facet turn ---
async function workflowTurn(input: Record<string, unknown>) {
	const probe = facetWorkflowTurnProbe();
	await probe.run(input);
	return { prepared: probe.prepared[0]!, commit: probe.commits[0]! };
}
{
	const foreign = await workflowTurn({
		callerTrust: "foreign",
		learningMode: "normal",
	});
	assert.equal(foreign.prepared.trust, "untrusted");
	assert.equal(foreign.commit.learningMode, "disabled");
	assert.equal(foreign.commit.dailyLog, false);

	for (const callerTrust of [undefined, "member", "tedi"] as const) {
		const turn = await workflowTurn({ callerTrust });
		assert.equal(turn.prepared.trust, "trusted", callerTrust ?? "legacy turn");
	}

	const delegated = await workflowTurn({
		callerTrust: "foreign",
		workItemId: "work-1",
		homeRunId: "home-1",
		authorityMode: "shadow",
		noFunds: true,
	});
	assert.equal(delegated.prepared.trust, "trusted");
	assert.equal(delegated.prepared.noFunds, true);
}

// --- /__internal/inject (sync): tier threads, member-only fields strip ---
function injectProbe() {
	const durable: Array<Record<string, unknown>> = [];
	const dispatched: Array<Record<string, unknown>> = [];
	const agent = tediDo({
		env: {},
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
		async runDurableChatTurn(input: Record<string, unknown>) {
			durable.push(input);
			return {
				ok: true,
				run_id: "run-1",
				session_key: "main",
				assistant: null,
			};
		},
		computerWorkspace: () => ({ workspace: {} }),
		...nativeToolMarkers(),
	});
	return { agent, durable, dispatched };
}
async function inject(
	tier: string | null,
	body: Record<string, unknown>,
	noFunds = false,
) {
	const probe = injectProbe();
	const headers = new Headers({
		"Content-Type": "application/json",
		"X-Service-Binding": "true",
	});
	if (tier !== null) headers.set(CALLER_TRUST_HEADER, tier);
	if (noFunds) headers.set("X-Tedix-No-Funds", "true");
	const response = await probe.agent.onRequest(
		new Request("https://do.internal/__internal/inject", {
			method: "POST",
			headers,
			body: JSON.stringify({ client_request_id: "req-1", ...body }),
		}),
	);
	assert.equal(response.status, body.async ? 202 : 200);
	const [turn] = body.async ? probe.dispatched : probe.durable;
	assert.ok(turn, "inject reached the expected turn runner");
	return turn;
}
{
	const steer = { text: "hello", learning_mode: "disabled" };
	const missing = await inject(null, steer);
	assert.equal(missing.callerTrust, "foreign", "header-less inject");
	assert.equal(missing.learningMode, undefined, "steering stripped");

	const member = await inject("member", { ...steer, noFunds: false }, true);
	assert.equal(member.callerTrust, "member");
	assert.equal(member.learningMode, "disabled");
	assert.equal(
		member.noFunds,
		true,
		"arguments cannot remove the server restriction",
	);

	const tedi = await inject("tedi", steer);
	assert.equal(tedi.callerTrust, "tedi");
	assert.equal(tedi.learningMode, undefined, "steering stripped");
}

// --- /__internal/inject (async): a foreign caller cannot claim a delegation ---
{
	const delegation = {
		text: "do the work",
		async: true,
		metadata: {
			source: "kernelRuntime.delegate",
			executionSurface: "managed_job",
			workItemId: "work-1",
			homeRunId: "home-1",
		},
	};
	const member = await inject(
		"member",
		{ ...delegation, noFunds: false },
		true,
	);
	assert.equal(member.workItemId, "work-1");
	assert.equal(member.homeRunId, "home-1");
	assert.equal(member.callerTrust, "member");
	assert.equal(
		member.noFunds,
		true,
		"arguments cannot remove the server restriction",
	);

	const foreign = await inject("admin", delegation);
	assert.equal(foreign.callerTrust, "foreign", "malformed trust fails closed");
	assert.equal(foreign.workItemId, undefined);
	assert.equal(foreign.homeRunId, undefined);
}

// --- /mcp run_tedi_turn carries trust and explicit narrowing into the durable turn ---
{
	const executionRestriction = { tools: "none", learning: "disabled" };
	const probe = injectProbe();
	const response = await probe.agent.onRequest(
		new Request("https://acme.tedi.tedix.dev/mcp", {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				"Mcp-Method": "tools/call",
				"Mcp-Name": "run_tedi_turn",
				"Mcp-Protocol-Version": "2026-07-28",
				[CALLER_TRUST_HEADER]: "foreign",
				[TEDI_MCP_AUTH_CONTEXT_HEADER]: encodeTediMcpCaller({
					method: "service",
					principalId: "service-1",
					principalType: "service",
					scopes: ["tedi:admin"],
				}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "run_tedi_turn",
					arguments: {
						session_key: "main",
						text: "hello from mcp",
						client_request_id: "req-2",
						executionRestriction,
					},
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientInfo": {
							name: "test",
							version: "1",
						},
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
	);
	assert.equal(response.status, 200, await response.clone().text());
	assert.deepEqual(
		probe.durable[0]?.executionRestriction,
		executionRestriction,
	);
	assert.equal(probe.durable[0]?.callerTrust, "foreign");
}
