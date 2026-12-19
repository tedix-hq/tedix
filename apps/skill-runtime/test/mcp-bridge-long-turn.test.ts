import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import {
	SkillWorkflowTediTaskReferenceSchema,
	SkillWorkflowTediTaskSigningPayloadSchema,
	WORKFLOW_TEDI_TASK_SIGNATURE_CONTEXT,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";
import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
import type { McpCallRequest } from "../src/mcp-bridge";
import type { McpBridgeProps } from "../src/mcp-bridge-types";

mock.module("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
}));

const { callMcpTool, McpBridge } = await import("../src/mcp-bridge");

const props: McpBridgeProps = {
	manifest: {
		mcp: { acme_tedix: ["run_tedi_turn"] },
		network: false,
		rationale: { mode: "off" },
		expectedAnnotations: { destructive: false, readOnly: false },
		grounding: { required: false, minCausalScore: 1, enforce: "warn" },
		schedule: null,
		reliability: null,
		reason: { enabled: false, maxCalls: null },
	},
	tediId: "tedi-1",
	aggregateMcpSlug: "acme-unified",
	orgId: "org-1",
	skillId: "skill-1",
	runId: "run-1",
	executionEpoch: 0,
	namespaceToSlug: { acme_tedix: "acme-tedix" },
	mcpBaseHost: "mcp.example.test",
	serviceToken: "test-service-token",
};
const reservedProps = {
	...props,
	tediNamespace: "reviewer",
	manifest: { ...props.manifest, mcp: { tedi: ["run_tedi_turn"] } },
};
const request = {
	namespace: "acme_tedix",
	method: "run_tedi_turn",
	args: { text: "Judge", session_key: "judge" },
	workflow: {
		stepName: "judge",
		stepCount: 1,
		stepType: "do",
		attempt: 1,
		phase: "run",
		ordinal: 1,
	},
} satisfies McpCallRequest;
const reservedRequest = { ...request, namespace: "tedi" };

type RpcCall = {
	id: string;
	method: string;
	params: {
		taskId?: string;
		arguments?: { code?: string; client_request_id?: string };
	};
};
type RpcReply =
	| { result: unknown }
	| { error: { code: number; message: string } };

function rpcEnv(reply: (call: RpcCall) => RpcReply | Response) {
	return {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const call = (await new Request(input, init).json()) as RpcCall;
				const response = reply(call);
				return response instanceof Response
					? response
					: Response.json({ jsonrpc: "2.0", id: call.id, ...response });
			},
		},
	} as Parameters<typeof callMcpTool>[0];
}

function toolResult(value: unknown) {
	return { result: { structuredContent: value } };
}

function acceptedTask(taskId: string) {
	return toolResult({
		ok: true,
		accepted: true,
		pending: true,
		task: { id: taskId, pollWith: "tasks/get" },
	});
}

function rpcError(message: string) {
	return { error: { code: -32603, message } };
}

function nativeRun(call: RpcCall) {
	const turnKey = call.params.arguments?.code?.match(
		/"client_request_id":"(wftedi_[0-9a-f]{64})"/,
	)?.[1];
	assert.ok(turnKey, "reserved tedi dispatch uses a host-scoped key");
	return buildRuntimeRunId({ tediId: props.tediId, turnKey, surface: "mcp" });
}

const reply = { assistant: { content: "Verdict: two worth a reply." } };
const taskId = "tedi:tedi-1:run-judge";

function taskReadFixture(readError: string) {
	const calls: Array<[string, string | undefined]> = [];
	const env = rpcEnv(({ method, params }) => {
		calls.push([method, params.taskId]);
		if (method === "tools/call") return acceptedTask(taskId);
		if (calls.length === 2) return rpcError(readError);
		return { result: { taskId, status: "completed", result: reply } };
	});
	return { calls, env };
}

for (const readError of [
	"cognitive runtime request timed out after 10000ms",
	"cognitive runtime request failed: Network connection lost.",
	"cognitive runtime listEvents failed with status 503",
	"cognitive runtime listEvents failed",
]) {
	test(`an accepted turn settles after a transient read error: ${readError}`, async () => {
		const { calls, env } = taskReadFixture(readError);
		const result = await callMcpTool(env, props, {
			...request,
			args: {
				...request.args,
				text: `Judge these opportunities.\n${"Candidate thread summary. ".repeat(800)}`,
			},
		});
		assert.deepEqual(result, { __tedixMcpResult: true, value: reply });
		assert.deepEqual(calls, [
			["tools/call", undefined],
			["tasks/get", taskId],
			["tasks/get", taskId],
		]);
	});
}

test("a forbidden task read is final even if a later poll would succeed", async () => {
	const { calls, env } = taskReadFixture(
		"cognitive runtime listEvents failed with status 403",
	);
	await assert.rejects(
		callMcpTool(env, props, request),
		/listEvents failed with status 403/,
	);
	assert.deepEqual(calls, [
		["tools/call", undefined],
		["tasks/get", taskId],
	]);
});

const unknownAck =
	"Tedi run tedi-1:judge was dispatched but acknowledgement is unknown. Read its status or retry with the same client_request_id.";
const toolAckError = {
	result: { isError: true, content: [{ type: "text", text: unknownAck }] },
};

test("a persistently unknown acknowledgement stops after one direct redelivery", async () => {
	const ids: Array<string | undefined> = [];
	const env = rpcEnv(({ params }) => {
		ids.push(params.arguments?.client_request_id);
		return toolAckError;
	});
	await assert.rejects(
		callMcpTool(env, props, request),
		/acknowledgement is unknown/,
	);
	assert.ok(ids[0]);
	assert.deepEqual(ids, [ids[0], ids[0]]);
});

test("reserved dispatch recovers an unknown acknowledgement with the same turn identity", async () => {
	const runs: string[] = [];
	const env = rpcEnv((call) => {
		runs.push(nativeRun(call));
		return runs.length === 1 ? toolAckError : toolResult(reply);
	});
	assert.deepEqual(await callMcpTool(env, reservedProps, reservedRequest), {
		__tedixMcpResult: true,
		value: reply,
	});
	assert.deepEqual(runs, [runs[0], runs[0]]);
});

test("an unrelated direct dispatch failure is not redelivered", async () => {
	let dispatches = 0;
	const env = rpcEnv(() => {
		dispatches++;
		return rpcError("permission denied");
	});
	await assert.rejects(callMcpTool(env, props, request), /permission denied/);
	assert.equal(dispatches, 1);
});

test("HTTP acknowledgement failure redelivers the explicit client identity once", async () => {
	const ids: Array<string | undefined> = [];
	const env = rpcEnv(({ params }) => {
		ids.push(params.arguments?.client_request_id);
		if (ids.length === 1)
			return Response.json({ error: unknownAck }, { status: 500 });
		return toolResult(reply);
	});
	await callMcpTool(env, props, {
		...request,
		args: { ...request.args, client_request_id: "original-batch" },
	});
	assert.deepEqual(ids, ["original-batch", "original-batch"]);
});

test("a workflow retry keeps its generated identity and the next call gets a new one", async () => {
	const ids: string[] = [];
	const env = rpcEnv(({ params }) => {
		const id = params.arguments?.client_request_id;
		assert.ok(id);
		ids.push(id);
		return toolResult(reply);
	});
	for (const coordinates of [{}, { attempt: 2 }, { ordinal: 2 }]) {
		await callMcpTool(env, props, {
			...request,
			workflow: { ...request.workflow, ...coordinates },
		});
	}
	assert.equal(ids[0], ids[1]);
	assert.notEqual(ids[0], ids[2]);
});

for (const status of ["settled inline", "completed", "failed", "cancelled"]) {
	test(`reserved dispatch retains a signed task reference when ${status}`, async () => {
		let canonicalTaskId = "";
		const calls: string[] = [];
		const env = rpcEnv((call) => {
			calls.push(call.method);
			if (call.method === "tools/call") {
				const runId = nativeRun(call);
				canonicalTaskId = `tedi:${props.tediId}:${runId}`;
				return status === "settled inline"
					? toolResult({ ...reply, run_id: runId })
					: acceptedTask(canonicalTaskId);
			}
			assert.equal(call.params.taskId, canonicalTaskId);
			return { result: { taskId: canonicalTaskId, status, result: reply } };
		});
		const bridge = Object.assign(new McpBridge(), {
			env,
			ctx: { props: reservedProps },
		});
		const { tediTaskReference, ...outcome } = (await bridge.call(
			reservedRequest,
		)) as {
			tediTaskReference: unknown;
			__tedixMcpFailure?: true;
			error?: { message: string };
			value?: typeof reply;
		};
		if (status === "failed" || status === "cancelled") {
			assert.equal(outcome.__tedixMcpFailure, true);
			assert.match(
				outcome.error?.message ?? "",
				new RegExp(`^MCP_TASK_${status.toUpperCase()}:`),
			);
		} else {
			assert.equal(outcome.value?.assistant.content, reply.assistant.content);
		}

		const { signature, ...payload } =
			SkillWorkflowTediTaskReferenceSchema.parse(tediTaskReference);
		assert.equal(payload.taskId, canonicalTaskId);
		const key = await deriveHkdfHmacKey(
			props.serviceToken,
			WORKFLOW_TEDI_TASK_SIGNATURE_CONTEXT,
		);
		const digest = await hmacSha256(
			key,
			JSON.stringify(SkillWorkflowTediTaskSigningPayloadSchema.parse(payload)),
		);
		assert.equal(signature, Buffer.from(digest).toString("hex"));
		assert.deepEqual(
			calls,
			status === "settled inline"
				? ["tools/call"]
				: ["tools/call", "tasks/get"],
		);
	});
}

test("explicit polling keys cross steps but are isolated by workflow, epoch, and organization", async () => {
	const runs: string[] = [];
	const env = rpcEnv((call) => {
		const runId = nativeRun(call);
		runs.push(runId);
		return toolResult({ ...reply, run_id: runId });
	});
	for (const { stepName, ...scope } of [
		{ stepName: "dispatch" },
		{ stepName: "poll-later" },
		{ stepName: "dispatch", runId: "workflow-b" },
		{ stepName: "dispatch", executionEpoch: 1 },
		{ stepName: "dispatch", orgId: "org-2" },
	]) {
		await callMcpTool(
			env,
			{ ...reservedProps, ...scope },
			{
				...reservedRequest,
				workflow: { ...request.workflow, stepName },
				args: { ...request.args, client_request_id: "same-poll-key" },
			},
		);
	}
	assert.equal(runs[0], runs[1]);
	assert.equal(new Set(runs).size, 4);
});

for (const foreign of ["settled run", "pending task", "another tedi"]) {
	test(`rejects a foreign ${foreign} before polling or recording it`, async () => {
		const env = rpcEnv((call) => {
			assert.equal(call.method, "tools/call");
			if (foreign === "settled run") {
				return toolResult({ ...reply, run_id: "unrelated-run" });
			}
			return acceptedTask(
				foreign === "pending task"
					? "tedi:tedi-1:unrelated-run"
					: `tedi:other-tedi:${nativeRun(call)}`,
			);
		});
		const recordTask = mock(() => {});
		await assert.rejects(
			callMcpTool(env, reservedProps, reservedRequest, recordTask),
			/WORKFLOW_TEDI_TASK_ORIGIN_MISMATCH/,
		);
		assert.equal(recordTask.mock.calls.length, 0);
	});
}
