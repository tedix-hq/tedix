import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "bun:test";
import { unwrapJsonRpcToolResult } from "@tedix/mcp-shared/tool-result";
import { DISPATCH_SHIM } from "../src/runner";
import { WORKFLOW_FETCH_GATE_MODULE } from "../src/runner-fetch-gate";
import {
	connectionRecoveryPath,
	requirePendingConnectionRecovery,
} from "../src/workflow-connection-recovery";

// Execute the production-generated shim against a durable-step cache. This
// proves continuation behavior rather than matching strings in its source.
class PermanentError extends Error {}
const localContext = new AsyncLocalStorage<Record<string, unknown>>();
const imports = DISPATCH_SHIM.match(
	/import \{([\s\S]*?)\} from "\.\/workflow-fetch-gate\.js";/,
)![1]!
	.replace(/^[\s\S]*import \{/, "")
	.split(",")
	.map((name) => name.trim())
	.filter(Boolean);
const strip = (source: string) =>
	source
		.replace(/import [\s\S]*? from [^;]+;/g, "")
		.replace(/export default TenantSkillWorkflow;/g, "")
		.replace(/export \{[^}]+\};/g, "")
		.replace(/export /g, "");
const helpers = new Function(
	"NonRetryableError",
	"workflowCallContext",
	`${strip(WORKFLOW_FETCH_GATE_MODULE)}; return {${imports.join(",")}};`,
)(PermanentError, localContext);
const runtime = new Function(
	"WorkflowEntrypoint",
	"NonRetryableError",
	"workflowCallContext",
	"userMod",
	...imports,
	`${strip(DISPATCH_SHIM)}; return {wrapStep, buildMcpProxy, makeTimeline};`,
)(
	class {},
	PermanentError,
	localContext,
	{},
	...imports.map((name) => helpers[name]),
);
const recovery = {
	providerId: "calendar",
	connectionInstanceId: "11111111-1111-4111-8111-111111111111",
	scope: "user",
	scopes: ["calendar"],
};
const runContext = {
	runId: "run",
	executionEpoch: 3,
	orgId: "org",
	tediId: "tedi",
	skillId: "skill",
};

type BridgeRequest = {
	method: string;
	args?: unknown;
	approval?: "park" | "resume";
	connectionBinding?: typeof recovery;
	workflow: { stepCount: number };
};
type Artifact = Record<string, unknown>;

function workflowFixture({
	call,
	retryLimit = 0,
	beforeRecord,
	writeBlob,
	waitForEvent,
}: {
	call?: (request: BridgeRequest) => Promise<unknown>;
	retryLimit?: number;
	beforeRecord?: (path: string) => void;
	writeBlob?: (payload: Artifact) => Promise<{ ok: true }>;
	waitForEvent?: (options: { type: string }) => Promise<unknown>;
} = {}) {
	const steps = new Map<string, unknown>();
	const events = new Map<string, unknown>();
	const artifacts = new Map<string, Artifact>();
	const writes: string[] = [];
	const counts = new Map<string, number>();
	let insideStep = false;
	const native = {
		do: async (
			name: string,
			configOrCallback: Artifact | ((context: unknown) => Promise<unknown>),
			callback?: (context: unknown) => Promise<unknown>,
		) => {
			const count = (counts.get(name) ?? 0) + 1;
			counts.set(name, count);
			const key = `${name}:${count}`;
			if (steps.has(key)) return structuredClone(steps.get(key));
			const run =
				typeof configOrCallback === "function" ? configOrCallback : callback!;
			insideStep = true;
			try {
				for (let attempt = 1; ; attempt++) {
					try {
						const value = await run({
							step: { name, count },
							attempt,
							config: {},
						});
						steps.set(key, structuredClone(value));
						return value;
					} catch (error) {
						// The dynamic Worker stub loses the thrown error's class.
						if (attempt > retryLimit) throw error;
					}
				}
			} finally {
				insideStep = false;
			}
		},
		waitForEvent: async (name: string, options: { type: string }) => {
			if (!events.has(name)) {
				assert.ok(waitForEvent, `unexpected event wait: ${name}`);
				events.set(name, await waitForEvent(options));
			}
			return structuredClone(events.get(name));
		},
	};
	const env = {
		__ARTIFACT_BRIDGE__: {
			record: async ({ path, value }: { path: string; value: Artifact }) => {
				beforeRecord?.(path);
				writes.push(path);
				artifacts.set(path, structuredClone(value));
			},
			recordOnce: async () => {},
			writeBlob,
		},
		__MCP_BRIDGE__: { call },
	};
	return {
		artifacts,
		writes,
		get mcp() {
			return runtime.buildMcpProxy(env, runContext);
		},
		step() {
			counts.clear();
			return runtime.wrapStep(native, env, runtime.makeTimeline(), runContext);
		},
		get insideStep() {
			return insideStep;
		},
	};
}

function scenario(
	options: {
		changed?: boolean;
		priorNetwork?: boolean;
		priorCall?: boolean;
		unverified?: boolean;
		approval?: boolean;
		timeout?: boolean;
		providerMarker?: boolean;
		storeFailure?: boolean;
		alwaysMissing?: boolean;
	} = {},
) {
	let connected = false;
	let waits = 0;
	let prior = 0;
	let providerEffects = 0;
	const calls: BridgeRequest[] = [];
	const fixture = workflowFixture({
		beforeRecord(path) {
			if (options.storeFailure && path.includes("/controls/"))
				throw new Error("durable store unavailable");
		},
		async call(request) {
			calls.push(request);
			if (options.priorCall && request.method === "read")
				return { __tedixMcpResult: true, value: { busy: false } };
			if (options.approval)
				throw new Error("MCP_INPUT_REQUIRED: approval needed");
			const required = { __tedixConnectionRequired: true, recovery };
			if (options.providerMarker)
				return { __tedixMcpResult: true, value: required };
			if (!connected || options.alwaysMissing) return required;
			providerEffects++;
			return { __tedixMcpResult: true, value: { id: "event" } };
		},
		async waitForEvent({ type }) {
			waits++;
			assert.equal(providerEffects, 0, "no mutation before verification");
			const path = connectionRecoveryPath(runContext.executionEpoch, type);
			assert.equal(fixture.artifacts.get(path)?.status, "waiting");
			if (options.timeout) throw new PermanentError("event wait expired");
			connected = true;
			return {
				payload: { connectionVerified: !options.unverified, eventType: type },
				timestamp: new Date(),
			};
		},
	});
	return {
		async invoke() {
			const step = fixture.step();
			await step.do("prior", async () => ++prior);
			return step.do("book", async () => {
				if (options.priorNetwork)
					localContext.getStore()!.directNetworkStarted = true;
				if (options.priorCall) await fixture.mcp.calendar.read({});
				return fixture.mcp.calendar.create_event({
					title: options.changed && connected ? "changed" : "unchanged",
				});
			});
		},
		calls,
		artifacts: fixture.artifacts,
		get waits() {
			return waits;
		},
		get prior() {
			return prior;
		},
		get effects() {
			return providerEffects;
		},
	};
}

test("retries with the verified connection and does not repeat the mutation on replay", async () => {
	const resumed = scenario();
	assert.deepEqual(await resumed.invoke(), { id: "event" });
	assert.equal(resumed.waits, 1);
	assert.equal(resumed.calls.length, 2);
	const [initial, retried] = resumed.calls;
	assert.equal(retried!.workflow.stepCount, initial!.workflow.stepCount);
	assert.deepEqual(retried!.connectionBinding, recovery);
	assert.ok(
		[...resumed.artifacts.values()].some(
			(value) => value.status === "resolved" && value.stepName === "book",
		),
	);

	await resumed.invoke();
	assert.equal(resumed.prior, 1, "replay keeps earlier completed steps");
	assert.equal(
		resumed.effects,
		1,
		"replay does not repeat the provider mutation",
	);
});

test("replaying a completed step keeps its result without republishing evidence", async () => {
	const fixture = workflowFixture();
	await fixture.step().do("completed", async () => "original");
	const writes = fixture.writes.length;
	assert.ok(writes > 0);
	assert.equal(
		await fixture.step().do("completed", async () => assert.fail("step reran")),
		"original",
	);
	assert.equal(fixture.writes.length, writes);
});

test("writes generated media outside the native step and omits it from JSON evidence", async () => {
	const media = { mimeType: "image/png", imageBase64: "aGVsbG8=", bytes: 5 };
	const blobs: Artifact[] = [];
	const fixture = workflowFixture({
		async writeBlob(payload) {
			assert.equal(
				fixture.insideStep,
				false,
				"blob RPC can deadlock the native step",
			);
			blobs.push(payload);
			return { ok: true };
		},
	});
	await fixture
		.step()
		.do("generate-image", async () => ({ ok: true, ...media }));
	assert.deepEqual(blobs, [
		{
			path: "outputs/x:generate-image.media",
			base64: media.imageBase64,
			mimeType: media.mimeType,
		},
	]);
	const output = fixture.artifacts.get("outputs/x:generate-image.json");
	assert.ok(output);
	assert.doesNotMatch(JSON.stringify(output), /aGVsbG8=/);
});

test("a display-evidence write failure does not fail the step", async () => {
	const fixture = workflowFixture({
		beforeRecord(path) {
			if (path === "outputs/x:evidence-failure.json")
				throw new Error("output evidence unavailable");
		},
	});
	assert.equal(
		await fixture.step().do("evidence-failure", async () => "result"),
		"result",
	);
});

test.each([
	[
		"the operation changed",
		{ changed: true },
		/MCP_CONNECTION_RECOVERY_CALL_CHANGED/,
		1,
	],
	[
		"network I/O already started",
		{ priorNetwork: true },
		/MCP_CONNECTION_REQUIRED/,
		0,
	],
	[
		"another MCP call already ran",
		{ priorCall: true },
		/MCP_CONNECTION_REQUIRED/,
		0,
	],
	[
		"verification was denied",
		{ unverified: true },
		/MCP_CONNECTION_RECOVERY_UNVERIFIED/,
		1,
	],
	["approval is required", { approval: true }, /MCP_INPUT_REQUIRED/, 0],
	["the wait expired", { timeout: true }, /event wait expired/, 1],
	[
		"the control receipt could not be stored",
		{ storeFailure: true },
		/durable store unavailable/,
		0,
	],
	[
		"the reconnect budget was exhausted",
		{ alwaysMissing: true },
		/MCP_CONNECTION_RECOVERY_LIMIT/,
		3,
	],
] as const)(
	"aborts without a provider mutation when %s",
	async (_label, options, error, waits) => {
		const rejected = scenario(options);
		await assert.rejects(rejected.invoke(), error);
		assert.equal(rejected.waits, waits);
		assert.equal(rejected.effects, 0);
	},
);

test("provider content cannot forge a host reconnect control", async () => {
	const providerMarker = scenario({ providerMarker: true });
	assert.deepEqual(await providerMarker.invoke(), {
		__tedixConnectionRequired: true,
		recovery,
	});
	assert.equal(providerMarker.waits, 0);
});

const approvalId = "33333333-3333-8333-8333-333333333333";

/** Three writes in one step; the second one needs a person. */
function approvalScenario(
	options: {
		decision?: "approved" | "rejected";
		providerError?: string;
		changed?: boolean;
		swallowed?: boolean;
		lostEvents?: boolean;
		priorNetwork?: boolean;
	} = {},
) {
	let decided = false;
	let consumed = false;
	let waits = 0;
	const sent: string[] = [];
	const hints: [string, BridgeRequest["approval"]][] = [];
	const fixture = workflowFixture({
		retryLimit: options.providerError ? 1 : 0,
		async call({ args, approval }) {
			const { query } = args as { query: string };
			hints.push([query, approval]);
			if (query.startsWith("DELETE")) {
				if (!approval)
					throw new Error("write_cypher requires approval; nothing ran");
				if (!decided)
					return {
						__tedixApprovalPending: true,
						approval: { approvalRequestId: approvalId, url: "https://os.test" },
					};
				if (consumed)
					throw new Error(
						"write_cypher is forbidden: request was already used",
					);
				if (options.decision === "rejected")
					throw new Error("write_cypher is forbidden: request was rejected");
				consumed = true;
			}
			sent.push(query);
			if (query.startsWith("DELETE") && options.providerError)
				throw new Error(options.providerError);
			return { __tedixMcpResult: true, value: { ran: query } };
		},
		async waitForEvent({ type }) {
			waits++;
			assert.equal(type, `tool_approval_${approvalId.replaceAll("-", "")}`);
			if (options.lostEvents && waits < 3) throw new Error("wait timed out");
			decided = true;
			return { payload: {}, timestamp: new Date() };
		},
	});
	return {
		sent,
		hints,
		artifacts: fixture.artifacts,
		get waits() {
			return waits;
		},
		invoke: () =>
			fixture.step().do("write-graph", async () => {
				if (options.priorNetwork)
					localContext.getStore()!.directNetworkStarted = true;
				const results = [];
				for (const query of [
					"MERGE cards",
					options.changed && decided ? "DELETE everything" : "DELETE links",
					"MERGE links",
				]) {
					const write = fixture.mcp.graph.write_cypher({ query });
					results.push(
						await (options.swallowed ? write.catch(() => null) : write),
					);
				}
				return results;
			}),
	};
}

test.each([{}, { swallowed: true }, { lostEvents: true }])(
	"waits for a person mid-step and then sends each write exactly once (%o)",
	async (options) => {
		const run = approvalScenario(options);
		const expected = ["MERGE cards", "DELETE links", "MERGE links"];
		assert.deepEqual(
			await run.invoke(),
			expected.map((query) => ({ ran: query })),
		);
		assert.deepEqual(run.sent, expected);
		assert.deepEqual(run.hints.at(-2), ["DELETE links", "resume"]);
		assert.equal(run.waits, options.lostEvents ? 3 : 1);
		// An engine replay answers from the durable steps.
		await run.invoke();
		assert.deepEqual(run.sent, expected);
		// The run page finds the open request on the wait itself.
		assert.ok(
			[...run.artifacts.values()].some(
				(value) =>
					value.kind === "workflow_step_wait_for_event" &&
					(value.toolApproval as { approvalRequestId?: string })
						?.approvalRequestId === approvalId,
			),
		);
	},
);

test("keeps the approved provider failure without retrying or replaying the call", async () => {
	const providerError = "MCP upstream returned 503: provider is unavailable";
	const run = approvalScenario({ providerError });
	for (let replay = 0; replay < 2; replay++) {
		await assert.rejects(run.invoke(), { message: providerError });
	}
	assert.deepEqual(run.sent, ["MERGE cards", "DELETE links"]);
	assert.equal(
		run.hints.filter(([, approval]) => approval === "resume").length,
		1,
	);
	assert.ok(
		[...run.artifacts.values()].some(
			(value) =>
				value.status === "failed" &&
				value.kind === "workflow_mcp_call" &&
				value.retryable === false &&
				(value.error as Error | undefined)?.message === providerError,
		),
	);
});

test.each([
	["the reviewer rejected it", { decision: "rejected" }, /forbidden/, 1],
	["the call changed", { changed: true }, /MCP_APPROVAL_CALL_CHANGED/, 1],
	["the step used the network", { priorNetwork: true }, /requires approval/, 0],
] as const)(
	"never sends the write that needs a person when %s",
	async (_label, options, error, waits) => {
		const run = approvalScenario(options);
		await assert.rejects(run.invoke(), error);
		assert.deepEqual(run.sent, ["MERGE cards"]);
		assert.equal(run.waits, waits);
	},
);

const eventType = "connection_recovery_" + "a".repeat(24);
test("rejects recovery identities that cannot name a valid control artifact", () => {
	assert.throws(() =>
		connectionRecoveryPath(2, "connection_recovery_../escape"),
	);
	assert.throws(() => connectionRecoveryPath(-1, eventType));
});

const receipt = {
	schemaVersion: 1,
	status: "waiting",
	eventType,
	executionEpoch: 3,
	stepName: "book",
	logicalCount: 1,
	namespace: "calendar",
	method: "create_event",
	requestDigest: "b".repeat(64),
	recovery,
};
const fakeDb = (value: unknown) =>
	({
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => [{ contentInline: JSON.stringify(value) }],
				}),
			}),
		}),
	}) as Parameters<typeof requirePendingConnectionRecovery>[0];
const event = {
	organizationId: "org",
	runId: "run",
	executionEpoch: 3,
	type: eventType,
	payload: { connectionVerified: true, eventType },
};
test("requires a verified event and pending receipt in the current epoch", async () => {
	await requirePendingConnectionRecovery(fakeDb(receipt), event);
	for (const [stored, incoming] of [
		[
			receipt,
			{ ...event, payload: { ...event.payload, connectionVerified: false } },
		],
		[{ ...receipt, status: "resolved" }, event],
		[receipt, { ...event, executionEpoch: 4 }],
	] as const) {
		await assert.rejects(
			requirePendingConnectionRecovery(fakeDb(stored), incoming),
			/Unverified or stale connection recovery/,
		);
	}
});

test.each([
	{ sensitive: false, failed: false },
	{ sensitive: false, failed: true },
	{ sensitive: true, failed: false },
	{ sensitive: true, failed: true },
])(
	"canonical task reference in call evidence (sensitive=$sensitive, failed=$failed)",
	async ({ sensitive, failed }) => {
		const taskReference = { signature: "host-signed", runId: "canonical-run" };
		const fixture = workflowFixture({
			async call() {
				return failed
					? {
							__tedixMcpFailure: true,
							tediTaskReference: taskReference,
							error: { message: "MCP_TASK_FAILED: reviewer task failed" },
						}
					: {
							__tedixMcpResult: true,
							tediTaskReference: taskReference,
							value: { assistant: { content: "recorded reply" } },
						};
			},
		});
		const result = fixture
			.step()
			.do("review", sensitive ? { sensitive: "output" } : {}, () =>
				fixture.mcp.tedi.run_tedi_turn({ text: "Review" }),
			);
		if (failed) await assert.rejects(result);
		else await result;
		const evidence = fixture.artifacts.get(
			"epochs/3/steps/x:review/1/attempts/1/calls/run/1.json",
		);
		assert.equal(evidence?.status, failed ? "failed" : "succeeded");
		if (failed && !sensitive) assert.equal(evidence?.retryable, false);
		assert.deepEqual(
			evidence?.tediTaskReference,
			sensitive ? undefined : taskReference,
		);
		if (sensitive && !failed)
			assert.doesNotMatch(JSON.stringify(evidence), /recorded reply/);
	},
);

test.each([false, true])(
	"bounded evaluation diagnostic in failure evidence (sensitive=%s)",
	async (sensitive) => {
		const diagnostic = {
			code: "EVALUATION_READ_BOUNDARY_UNCONFIRMED",
			message: "Evaluation instruction read boundary was not confirmed",
			evaluationTransportReceipt: {
				version: 1,
				gatewaySource: "a".repeat(40),
				environment: "production",
				toolId: "fixture__artifact_read_file",
				toolInputSchemaSha256: "b".repeat(64),
				configuredTarget: {
					origin: "https://fixture.tedi.example",
					path: "/mcp",
				},
				transport: "TEDI_SERVICE",
				evaluationInstructions: true,
				runtime: {
					version: 1,
					runtimeSource: "c".repeat(40),
					environment: "production",
					tediId: "fixture-tedi",
					slug: "fixture",
					evaluationInstructionsPresent: false,
					evaluationInstructions: false,
				},
			},
		};
		const fixture = workflowFixture({
			async call() {
				return unwrapJsonRpcToolResult(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						result: {
							isError: true,
							content: [
								{
									type: "text",
									text: `Execution error: Error: ${JSON.stringify(diagnostic)}`,
								},
							],
						},
					}),
					"code",
				);
			},
		});
		await assert.rejects(
			fixture
				.step()
				.do("evaluate", sensitive ? { sensitive: "output" } : {}, () =>
					fixture.mcp.tedi.artifact_read_file({
						path: "AGENTS.md",
						evaluationInstructions: true,
					}),
				),
		);
		const evidence = fixture.artifacts.get(
			"epochs/3/steps/x:evaluate/1/attempts/1/calls/run/1.json",
		);
		assert.ok(evidence);
		if (sensitive) {
			assert.doesNotMatch(JSON.stringify(evidence), /gatewaySource/);
		} else {
			const { message } = evidence.error as { message: string };
			assert.deepEqual(
				JSON.parse(message.slice(message.indexOf("{"))),
				diagnostic,
			);
		}
	},
);
