import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { CALLER_TRUST_HEADER } from "@tedix/mcp-shared/auth/caller-trust";
import {
	facetWorkflowTurnProbe,
	memoryStorage,
	nativeToolMarkers,
	tediDo,
	workflowImageBucketProbe,
} from "../test/tedi-do";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";

const image = {
	kind: "base64",
	data: "aGk=",
	mediaType: "image/png",
	fileName: "image.png",
};

// Sync inject and MCP run_tedi_turn both route to durable dispatch.
{
	const durable: Array<Record<string, unknown>> = [];
	const agent = tediDo({
		env: {},
		name: "isolate-acme",
		state: { tediId: "tedi-1", orgId: "org-1", slug: "acme" },
		async ensureIdentity() {},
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
	const inject = await agent.onRequest(
		new Request("https://do.internal/__internal/inject", {
			method: "POST",
			headers: { "X-Service-Binding": "true", [CALLER_TRUST_HEADER]: "member" },
			body: JSON.stringify({
				text: "hello",
				client_request_id: "req-1",
				trace_id: "trace-1",
				learning_mode: "disabled",
			}),
		}),
	);
	assert.equal(inject.status, 200);
	assert.equal(durable[0]?.traceId, "trace-1");
	assert.equal(durable[0]?.learningMode, "disabled");

	const mcp = await agent.onRequest(
		new Request("https://acme.tedi.tedix.dev/mcp", {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				"Mcp-Method": "tools/call",
				"Mcp-Name": "run_tedi_turn",
				traceparent: "00-aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa-0123456789abcdef-01",
				"Mcp-Protocol-Version": "2026-07-28",
				[TEDI_MCP_AUTH_CONTEXT_HEADER]: encodeTediMcpCaller({
					method: "service",
					principalId: "service-1",
					principalType: "service",
					scopes: ["tedi:admin"],
				}),
				"X-Tedix-Skill-Run-Id": "skill-run-1",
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
	assert.equal(mcp.status, 200, await mcp.clone().text());
	assert.equal(durable[1]?.text, "hello from mcp");
	assert.equal(durable[1]?.traceId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
	assert.equal(durable[1]?.gatewayAttributionRunId, "skill-run-1");
}

function durableProbe(
	options: {
		contextFails?: boolean;
		images?: unknown[];
		bucket?: unknown;
	} = {},
) {
	const storage = memoryStorage();
	const put = storage.put.bind(storage);
	storage.put = async (key, value) => {
		if (options.contextFails && key.startsWith("wfctx:"))
			throw new Error("dispatch context unavailable");
		return put(key, value);
	};
	const dispatched: Array<Record<string, unknown>> = [];
	const events: string[] = [];
	const dangling: string[] = [];
	const agent = tediDo({
		env: {
			TEDI_STORAGE: options.bucket,
			CHAT_TURN_WORKFLOW: {
				get: async () => {
					throw new Error("(instance.not_found)");
				},
			},
		},
		async resolveAttachmentTurn(text: string) {
			return { content: text, images: options.images ?? [] };
		},
		name: "isolate-acme",
		state: { tediId: "tedi-1", orgId: "org-1", slug: "acme" },
		ctx: { storage },
		async ensureIdentity() {},
		logDanglingTurnIfAny(_sessionKey: string, surface: string) {
			dangling.push(surface);
		},
		sessionRepo: { findTurnByIdempotencyKey: () => null },
		async schedule() {
			return { id: "watchdog" };
		},
		async runWorkflow(_name: string, params: Record<string, unknown>) {
			dispatched.push(params);
		},
		async getPlatformClient() {
			return {
				async recordRuntimeEvent(event: { kind: string }) {
					events.push(event.kind);
				},
			};
		},
	});
	return { agent, storage, dispatched, events, dangling };
}
// Durable dispatch acknowledges pending work and forwards the caller's mode.
{
	const probe = durableProbe();
	const receipt = await probe.agent.runDurableChatTurn({
		sessionKey: "main",
		text: "hello",
		clientRequestId: "req-1",
		traceId: "trace-1",
		learningMode: "disabled",
	});
	assert.equal(receipt.pending, true);
	assert.equal(probe.dispatched[0]?.traceId, "trace-1");
	assert.equal(probe.dispatched[0]?.learningMode, "disabled");
	assert.ok(probe.events.length > 0, "the queued turn is recorded");
	assert.deepEqual(probe.dangling, ["runDurableChatTurn"]);
}
{
	// The workflow turn binds the trace into facet setup and the ledger mirror.
	const prepared: Array<Record<string, unknown>> = [];
	const probe = facetWorkflowTurnProbe({
		fields: {
			async prepareMcpFacetTurn(input: Record<string, unknown>) {
				prepared.push(input);
				return { system: "SYSTEM", tools: {}, turnBinding: null };
			},
		},
	});
	await probe.run({ traceId: "trace-9" });
	assert.equal(prepared[0]?.traceId, "trace-9");
	assert.equal(probe.commits[0]?.traceId, "trace-9");

	const mirrored: Array<Record<string, unknown>> = [];
	const commit = tediDo({
		ctx: { storage: memoryStorage(), waitUntil() {} },
		keepAliveWhile: (run: () => Promise<unknown>) => run(),
		mcpRuntime: null,
		async ensureIdentity() {},
		sessionHarness: { appendTurn: async () => true },
		broadcast() {},
		toolCallRefsForRun: () => [],
		toolExecutionEvidenceForRun: () => [],
		async onLedgerMirror(payload: Record<string, unknown>) {
			mirrored.push(payload);
		},
		async dispatchTurnMemoryEffects() {},
		enqueueCompaction() {},
	});
	await commit.commitAssistantTurnImpl({
		sessionKey: "main",
		runId: "run-1",
		traceId: "trace-9",
		conversationId: "conversation",
		userTs: 1,
		userText: "hello",
		assistantText: "done",
		stopReason: "stop",
		toolCalls: [],
	});
	assert.equal(mirrored[0]?.traceId, "trace-9");

	// Terminal failure mirroring keeps the retained trace.
	const failed: Array<Record<string, unknown>> = [];
	const failure = tediDo({
		ctx: {
			storage: memoryStorage({
				"wfctx:wf-1": {
					runId: "run-1",
					traceId: "trace-9",
					sessionKey: "main",
					userText: "hello",
					userTs: 1,
				},
			}),
		},
		sessionHarness: { appendTurn: async () => true },
		async mirrorFailedTurn(input: Record<string, unknown>) {
			failed.push(input);
		},
		async clearWorkflowDispatch() {},
	});
	await failure.mirrorWorkflowFailure("wf-1", "boom", "It failed.");
	assert.equal(failed[0]?.traceId, "trace-9");
}

// Workflow execution also checks for dangling turns.
{
	const surfaces: string[] = [];
	const probe = facetWorkflowTurnProbe({
		fields: {
			logDanglingTurnIfAny(_sessionKey: string, surface: string) {
				surfaces.push(surface);
			},
		},
	});
	await probe.run({});
	assert.deepEqual(surfaces, ["facetWorkflowTurn"]);

	// The probe reads only the recent-window cache and never throws.
	tediDo({
		env: {},
		state: {},
		sessionRepo: {
			latestMessageHeader() {
				throw new Error("cache unavailable");
			},
		},
	}).logDanglingTurnIfAny("main", "facetWorkflowTurn");
}

// Large images travel by reference; redelivery retains the original context.
{
	const images = [
		{
			...image,
			kind: "url",
			data: `data:image/png;base64,${Buffer.alloc(1024 * 1024).toString("base64")}`,
		},
	];
	const store = workflowImageBucketProbe();
	const probe = durableProbe({ images, bucket: store.bucket });
	const input = {
		sessionKey: "main",
		text: "inspect",
		clientRequestId: "image-request",
	};
	await probe.agent.runDurableChatTurn({ ...input, traceId: "trace-original" });
	const params = probe.dispatched[0]!;
	assert.ok(JSON.stringify(params).length < 2048);
	const refs = params.imageRefs as Array<{ key: string }>;
	assert.equal(refs.length, 1);
	assert.ok(store.objects.has(refs[0]!.key), "the dispatched reference exists");

	await new Promise((resolve) => setTimeout(resolve, 5));
	const retried = await probe.agent.runDurableChatTurn({
		...input,
		traceId: "trace-retry",
	});
	assert.equal(retried.pending, true);
	assert.equal(
		probe.dispatched.length,
		1,
		"same original retry never dispatches twice",
	);
	const context = [...probe.storage.data.entries()].find(([key]) =>
		key.startsWith("wfctx:"),
	)?.[1] as { traceId: string; userTs: number } | undefined;
	assert.equal(context?.traceId, "trace-original");
	assert.equal(context?.userTs, params.userTs);
}

{
	const failed = durableProbe({
		images: [image],
		bucket: {
			get: async () => null,
			put: async () => {
				throw new Error("R2 unavailable");
			},
		},
	});
	await assert.rejects(
		failed.agent.runDurableChatTurn({
			sessionKey: "main",
			text: "inspect",
			clientRequestId: "failed-image",
		}),
		/R2 unavailable/,
	);
	assert.deepEqual(
		failed.dispatched,
		[],
		"image persistence fails closed before native admission",
	);
}

// Only one workflow may claim a run, even before there are any images.
{
	const { agent } = durableProbe();
	const journal = agent.imageCleanupJournal();
	await Promise.all([
		journal.withRun("race", () =>
			journal.claim("race", "workflow-race", [], "main"),
		),
		assert.rejects(
			journal.withRun("race", () =>
				journal.claim("race", "other-workflow", [], "main"),
			),
			/workflow_image_conflict/,
		),
	]);
}

// Retries cannot add, remove, or replace attachments on an accepted turn.
{
	const images: unknown[] = [];
	const store = workflowImageBucketProbe();
	const probe = durableProbe({ images, bucket: store.bucket });
	const run = (clientRequestId: string) =>
		probe.agent.runDurableChatTurn({
			sessionKey: "main",
			text: "hello",
			clientRequestId,
		});
	await run("original-text");
	assert.equal(
		store.objects.size,
		0,
		"ordinary text dispatch does no R2 writes",
	);
	images.push(image);
	await assert.rejects(run("original-text"), /workflow_image_conflict/);
	await run("original-image");
	images.pop();
	await assert.rejects(run("original-image"), /workflow_image_conflict/);
	images.push({ ...image, data: "Ynk=" });
	await assert.rejects(run("original-image"), /workflow_image_conflict/);
	assert.equal(probe.dispatched.length, 2, "changed retries never dispatch");
}

// The original leak: successful R2 persistence followed by failed dispatch-context storage.
{
	const store = workflowImageBucketProbe();
	const options = {
		contextFails: true,
		images: [image],
		bucket: store.bucket,
	};
	const probe = durableProbe(options);
	const run = (clientRequestId: string) =>
		probe.agent.runDurableChatTurn({
			sessionKey: "main",
			text: "inspect",
			clientRequestId,
		});
	await assert.rejects(run("context-failure"), /durable context unavailable/);
	assert.equal(probe.dispatched.length, 0);
	assert.equal(
		store.objects.size,
		2,
		"partial admission retains private objects for safe retry or recovery",
	);
	assert.equal((await probe.agent.imageCleanupJournal().redrive()).cleaned, 1);
	assert.equal(
		store.objects.size,
		0,
		"existing wake repairs predispatch leak without native execution",
	);
	options.contextFails = false;
	await assert.rejects(
		run("context-failure"),
		(error: Error) =>
			error.cause instanceof Error &&
			error.cause.message === "workflow_image_cleanup_already_started",
	);
	assert.equal(probe.dispatched.length, 0);
	assert.equal(
		store.objects.size,
		0,
		"completed cleanup cannot reopen the original upload",
	);
	await run("context-failure-new-operation");
	assert.equal(
		probe.dispatched.length,
		1,
		"a distinct admitted operation can upload and dispatch after prior cleanup",
	);
	assert.equal(store.objects.size, 2);
}

// Revocation while reading the manifest must prevent upload and dispatch.
for (const revoke of ["canceled", "quarantined", "owner_changed"] as const) {
	const store = workflowImageBucketProbe();
	const probe = durableProbe({
		images: [image],
		bucket: store.bucket,
	});
	const originalGet = store.bucket.get;
	store.bucket.get = async (...args) => {
		const result = await originalGet(...args);
		const [key, row] = [...probe.storage.data.entries()].find(([key]) =>
			key.startsWith("workflow-image-cleanup:"),
		)!;
		const cleanup = row as { runId: string; orgId: string };
		if (revoke === "canceled")
			probe.storage.kv.put(`wfcancel:${cleanup.runId}`, true);
		else if (revoke === "quarantined")
			probe.agent.runtimeAdmission().gate.quarantine();
		else probe.storage.kv.put(key, { ...cleanup, orgId: "foreign-org" });
		return result;
	};
	await assert.rejects(
		probe.agent.runDurableChatTurn({
			sessionKey: "main",
			text: "inspect",
			clientRequestId: `revoked-${revoke}`,
		}),
		/canceled|inactive|identity changed|owner|ownership/,
	);
	assert.equal(store.objects.size, 0, `${revoke}: no upload after revocation`);
	assert.equal(probe.dispatched.length, 0);
}
