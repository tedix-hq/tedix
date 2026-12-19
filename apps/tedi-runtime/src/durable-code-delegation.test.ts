import assert from "node:assert/strict";
import {
	createDurableCodeDelegation,
	createMachineDurableCodeDelegation,
	DURABLE_CODE_DELEGATION_HEADER,
	requiredDurableCodeCapability,
	type DurableCodeOperation,
} from "@tedix/mcp-shared/auth/durable-code-delegation";
import {
	applyDurableCodeRecoveryAuthority,
	canRecoverDurableCode,
	resolveDurableCodeDelegation,
} from "./durable-code-delegation";
import { handleMcp, type AgentMcpTools } from "./mcp-mount";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";
import {
	bindModernMcpRequest,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_CLIENT_CAPABILITIES_META_KEY,
} from "@tedix/mcp-shared/protocol";

const tediId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const now = 1_000_000;
const url = "https://cto.tedi.tedix.dev/mcp";
const RECOVER_HEADER = "X-Tedix-Auth-Can-Recover-Durable-Code";

const callBody = (params: Record<string, unknown>) =>
	JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
const delegatedRequest = (envelope: unknown, params: Record<string, unknown>) =>
	new Request(url, {
		method: "POST",
		headers: { [DURABLE_CODE_DELEGATION_HEADER]: JSON.stringify(envelope) },
		body: callBody(params),
	});

async function request(
	operation: DurableCodeOperation,
	args: Record<string, string | number>,
) {
	const envelope = await createDurableCodeDelegation({
		tediId,
		organizationId,
		operation,
		arguments: args,
		now,
		caller: {
			classification: "human",
			principal: {
				authenticated: true,
				verified: true,
				source: "aih-oauth",
				subject: "human-owner",
				email: "owner@example.com",
				orgId: organizationId,
				scopes: [requiredDurableCodeCapability(operation)],
				audiences: [],
			},
		},
	});
	return delegatedRequest(envelope, { name: operation, arguments: args });
}
const resolve = (request: Request, overrides: Record<string, unknown> = {}) =>
	resolveDurableCodeDelegation({
		request,
		trustedServiceBinding: true,
		tediId,
		organizationId,
		now,
		...overrides,
	});

// Human delegation: only lifecycle operations grant management; reads narrow
// to the read scope.
const inputs: Record<DurableCodeOperation, Record<string, string | number>> = {
	recover_code_execution: { execution_id: "exec-1" },
	run_durable_code: { code: "return 1" },
	list_code_executions: { limit: 20 },
	get_code_execution: { execution_id: "exec_1_uuid" },
	approve_code_execution: { execution_id: "exec_1_uuid" },
	reject_code_execution: { execution_id: "exec_1_uuid", seq: 0 },
	rollback_code_execution: { execution_id: "exec_1_uuid" },
};
const expected: Record<
	DurableCodeOperation,
	{ scope: string; canManage: boolean }
> = {
	recover_code_execution: { scope: "tedi:config.write", canManage: true },
	run_durable_code: { scope: "tedi:config.write", canManage: false },
	list_code_executions: { scope: "tedi:config.read", canManage: false },
	get_code_execution: { scope: "tedi:config.read", canManage: false },
	approve_code_execution: { scope: "tedi:config.write", canManage: true },
	reject_code_execution: { scope: "tedi:config.write", canManage: true },
	rollback_code_execution: { scope: "tedi:config.write", canManage: true },
};
for (const operation of Object.keys(inputs) as DurableCodeOperation[]) {
	const result = await resolve(await request(operation, inputs[operation]));
	assert.equal(result.kind, "verified");
	if (result.kind !== "verified") throw new Error("Expected delegated caller");
	assert.equal(result.caller.principalType, "user");
	assert.equal(result.caller.principalId, "human-owner");
	assert.equal(result.caller.delegatedToolName, operation);
	assert.deepEqual(result.caller.scopes, [expected[operation].scope]);
	assert.equal(result.canManage, expected[operation].canManage, operation);
}

// Transport trust, tenant binding and freshness.
const original = await request("get_code_execution", inputs.get_code_execution);
assert.deepEqual(await resolve(original, { trustedServiceBinding: false }), {
	kind: "denied",
	reason: "untrusted_transport",
});
for (const overrides of [
	{ organizationId: tediId },
	{ tediId: organizationId },
	{ now: now + 60_000 },
	{ now: now - 5_001 },
]) {
	assert.equal((await resolve(original, overrides)).kind, "denied");
}
assert.deepEqual(await resolve(new Request(url)), { kind: "absent" });

// The envelope binds the exact operation and arguments.
const headers = original.headers;
const tampered = (body: string) =>
	new Request(url, { method: "POST", headers, body });
for (const body of [
	callBody({
		name: "approve_code_execution",
		arguments: inputs.get_code_execution,
	}),
	callBody({
		name: "get_code_execution",
		arguments: { execution_id: "different" },
	}),
	callBody({
		name: "get_code_execution",
		arguments: { ...inputs.get_code_execution, extra: true },
	}),
	callBody({ name: "get_info", arguments: {} }),
	"[]",
]) {
	assert.equal((await resolve(tampered(body))).kind, "denied");
}

// Machine callers keep their own identity and never gain management.
const machineEnvelope = await createMachineDurableCodeDelegation({
	tediId,
	organizationId,
	operation: "run_durable_code",
	arguments: inputs.run_durable_code,
	now,
	caller: {
		classification: "api-key",
		principal: {
			authenticated: true,
			verified: true,
			source: "api-key",
			subject: "key-id",
			orgId: organizationId,
			scopes: ["mcp:tedis.write"],
			audiences: [],
		},
	},
});
const machineResult = await resolve(
	delegatedRequest(machineEnvelope, {
		name: "run_durable_code",
		arguments: inputs.run_durable_code,
	}),
);
assert.equal(machineResult.kind, "verified");
if (machineResult.kind !== "verified")
	throw new Error("Expected machine provenance");
assert.equal(machineResult.canManage, false);
assert.equal(machineResult.caller.principalType, "api_key");
assert.equal(machineResult.caller.principalId, "key-id");

// Protocol metadata from the API relay is attribution only, never authority.
const bound = bindModernMcpRequest(
	"tools/call",
	{ name: "get_code_execution", arguments: inputs.get_code_execution },
	{ clientName: "tedix-api-durable-code" },
);
const modern = (params: Record<string, unknown>) =>
	new Request(url, {
		method: "POST",
		headers: {
			...bound.headers,
			[DURABLE_CODE_DELEGATION_HEADER]: headers.get(
				DURABLE_CODE_DELEGATION_HEADER,
			)!,
		},
		body: callBody(params),
	});
assert.equal((await resolve(modern(bound.params))).kind, "verified");
const meta = bound.params._meta as Record<string, unknown>;
for (const invalidMeta of [
	{ ...meta, unknownAuthority: "admin" },
	{ ...meta, [MCP_PROTOCOL_VERSION_META_KEY]: "2025-03-26" },
	{ ...meta, [MCP_CLIENT_CAPABILITIES_META_KEY]: "not-an-object" },
	{ ...meta, [MCP_CLIENT_CAPABILITIES_META_KEY]: { arbitraryAuthority: true } },
]) {
	assert.equal(
		(await resolve(modern({ ...bound.params, _meta: invalidMeta }))).kind,
		"denied",
	);
}

// Exercise the same protocol binding, ingress delegation, private caller
// handoff, and native transport used by the API relay, without a Worker Loader.
async function invokeNative(
	operation: "list_code_executions" | "get_code_execution",
	tools: AgentMcpTools,
) {
	const delegated = await request(operation, inputs[operation]);
	const binding = bindModernMcpRequest(
		"tools/call",
		{ name: operation, arguments: inputs[operation] },
		{ clientName: "tedix-api-durable-code" },
	);
	const relayHeaders = new Headers(delegated.headers);
	for (const [name, value] of Object.entries(binding.headers))
		relayHeaders.set(name, value);
	relayHeaders.set("Content-Type", "application/json");
	relayHeaders.set("Accept", "application/json, text/event-stream");
	const relay = new Request(url, {
		method: "POST",
		headers: relayHeaders,
		body: callBody(binding.params),
	});
	const provenance = await resolve(relay);
	assert.equal(provenance.kind, "verified");
	if (provenance.kind !== "verified") throw new Error("Expected relay caller");
	relay.headers.set(
		TEDI_MCP_AUTH_CONTEXT_HEADER,
		encodeTediMcpCaller(provenance.caller),
	);
	relay.headers.set(
		"X-Tedix-Can-Manage-Durable-Code",
		String(provenance.canManage),
	);
	const response = await handleMcp(relay, "cto", tools);
	assert.equal(response.status, 200);
	const payload = (await response.json()) as {
		error?: unknown;
		result: { isError?: boolean; structuredContent?: unknown };
	};
	assert.equal(payload.error, undefined);
	return payload.result;
}
const unused = async () => {
	throw new Error("Unexpected unrelated tool invocation");
};
const baseTools: AgentMcpTools = {
	conversationGet: unused,
	conversationsList: unused,
	messagesRead: unused,
	messagesSend: unused,
};
const listProjection = { executions: [{ executionId: "exec_1_uuid" }] };
const getProjection = { executionId: "exec_1_uuid", status: "completed" };
const received: unknown[] = [];
const nativeTools: AgentMcpTools = {
	...baseTools,
	listCodeExecutions: async (input) => {
		received.push(input);
		return listProjection;
	},
	getCodeExecution: async (input) => {
		received.push(input);
		return getProjection;
	},
};
for (const [operation, projection] of [
	["list_code_executions", listProjection],
	["get_code_execution", getProjection],
] as const) {
	const result = await invokeNative(operation, nativeTools);
	assert.notEqual(result.isError, true);
	assert.deepEqual(result.structuredContent, projection);
}
assert.deepEqual(received, [
	inputs.list_code_executions,
	inputs.get_code_execution,
]);
const toolFailure = await invokeNative("get_code_execution", {
	...baseTools,
	getCodeExecution: async () => {
		throw new Error("Synthetic native handler failure");
	},
});
assert.equal(toolFailure.isError, true);

// Only a human-delegated recover call grants recovery; every other outcome
// overwrites a forged recovery header with false.
const forged = new Request(url, {
	method: "POST",
	headers: {
		Authorization: "Bearer fake-user-jwt",
		"X-API-Key": "fake-operator",
		"X-Service-Binding": "true",
		[RECOVER_HEADER]: "true",
	},
});
const recoveryCases = [
	[
		await resolve(
			await request("recover_code_execution", { execution_id: "exec_rec" }),
		),
		true,
	],
	[
		await resolve(
			await request("approve_code_execution", { execution_id: "exec_rec" }),
		),
		false,
	],
	[machineResult, false],
	[await resolve(forged), false],
	[{ kind: "denied" as const, reason: "invalid_envelope" }, false],
] as const;
for (const [resolved, canRecover] of recoveryCases) {
	assert.equal(canRecoverDurableCode(resolved), canRecover);
	const edgeHeaders = new Headers({ [RECOVER_HEADER]: "true" });
	applyDurableCodeRecoveryAuthority(edgeHeaders, resolved);
	assert.equal(edgeHeaders.get(RECOVER_HEADER), String(canRecover));
}
