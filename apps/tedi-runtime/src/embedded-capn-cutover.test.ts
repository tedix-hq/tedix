import "../test/mocked-core-store";
// Exercise the runtime edge and the embedded capability it mounts at /chat/capn.
import assert from "node:assert/strict";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { EmbeddedSession } from "@tedix/chat-transport/embedded-capability";
import { chatTurnProbe, tediDo } from "../test/tedi-do";
import { EDGE_TEDI, edgeFetch, tediRequest } from "../test/tedi-edge";
import {
	captured,
	embedded,
	EMBED_ORIGIN as ORIGIN,
	EMBED_SECRET as SECRET,
	embeddedToken as token,
} from "../test/embedded-edge";
import { embeddedUserText } from "./embedded-transcript";

// --- the public dispatch mounts one capability; the legacy routes are gone ---
{
	const agent = tediDo({ env: {} });
	for (const legacy of [
		"/chat/stream",
		"/chat/cancel",
		"/chat/approvals",
		"/chat/pin",
	]) {
		const before = captured.length;
		const { response } = await edgeFetch(
			tediRequest(legacy, { method: "POST", headers: { Origin: ORIGIN } }),
			{ doResponse: (request) => agent.onRequest(request) },
		);
		assert.equal(response.status, 404, legacy);
		assert.equal(captured.length, before, legacy);
	}
	const preflight = await edgeFetch(
		tediRequest("/chat/capn", {
			method: "OPTIONS",
			headers: { Origin: ORIGIN },
		}),
		{ env: { SECRETS_MASTER_KEY: SECRET } },
	);
	assert.equal(
		preflight.response.headers.get("Access-Control-Allow-Origin"),
		null,
		"the capability answers no CORS preflight",
	);
	assert.equal("request" in EmbeddedSession.prototype, false);
}

// --- every operation authenticates the signed session for this page origin ---
{
	const { adapter, forwarded } = await embedded();
	await assert.rejects(
		adapter.authorize("not-a-token"),
		/Unauthorized embedded capability/,
	);
	await assert.rejects(
		adapter.authorize(await token({ allowedOrigin: "https://evil.example" })),
		/Forbidden embedded capability/,
	);
	// Without a session key a token names no conversation: it must not open a
	// session or read a transcript with no session_key.
	const sessionless = await token({ sessionKey: undefined });
	const forwardedBefore = forwarded.length;
	await assert.rejects(
		adapter.authorize(sessionless),
		/Forbidden embedded capability/,
	);
	await assert.rejects(
		adapter.readTranscript(sessionless, new AbortController().signal),
		/Forbidden embedded capability/,
	);
	assert.equal(forwarded.length, forwardedBefore);
	const authority = await adapter.authorize(await token());
	assert.deepEqual(
		[
			authority.sessionKey,
			authority.subject,
			authority.tenant,
			authority.origin,
		],
		["embed:shop:1", "host-user-1", `${EDGE_TEDI.id}:8042`, ORIGIN],
	);
}

// --- a provider installation must also be authorized for this host and user ---
const provider = {
	providerInstallationId: "install-1",
	providerAppId: "33333333-3333-4333-8333-333333333333",
	providerAppName: "Example app",
};

{
	const denied = await embedded({
		"tedis/authorizeEmbeddedWidgetAccess": () => ({
			allowed: false,
			reason: "revoked",
		}),
	});
	await assert.rejects(
		denied.adapter.authorize(await token(provider)),
		/Embedded assistant access denied: revoked/,
	);
	// A provider credential is valid only on this capability, never on a
	// general runtime session.
	const general = await edgeFetch(
		tediRequest("/voice/provider-health", {
			headers: { Authorization: `Bearer ${await token(provider)}` },
		}),
		{ env: { SECRETS_MASTER_KEY: SECRET } },
	);
	assert.equal(general.response.status, 401);
	assert.match(
		await general.response.text(),
		/Use the embedded widget capability endpoint/,
	);
}

// --- approval lists expose only this session's embedded confirmations ---
{
	const actionType = "embedded_user_confirmation";
	const approval = { id: "approval-a", tediId: EDGE_TEDI.id, actionType };
	const payload = {
		sessionKey: "embed:shop:1",
		hostUserId: "host-user-1",
		hostOrganizationId: "8042",
		origin: ORIGIN,
	};
	const { adapter } = await embedded({
		"tediApprovals/list": () => ({
			data: [
				{ ...approval, payload },
				{
					...approval,
					id: "approval-b",
					payload: { ...payload, sessionKey: "embed:shop:2" },
				},
				{ ...approval, actionType: "mcp.tool_call", payload },
				{ ...approval, payload: {} },
			],
			pagination: { limit: 20, offset: 0, total: 41, hasMore: true },
		}),
	});
	const signal = new AbortController().signal;
	const list = async (claims: Record<string, unknown> = {}) =>
		adapter.listApprovals(await token(claims), signal);
	const pagination = { limit: 20, offset: 0, hasMore: false };
	assert.deepEqual(await list(), {
		data: [approval],
		pagination: { ...pagination, total: 1 },
	});
	// Even the same host user ID and session key do not cross organizations.
	assert.deepEqual(await list({ hostOrganizationId: "9000" }), {
		data: [],
		pagination: { ...pagination, total: 0 },
	});
}

// --- the transcript is read through the DO for this session only ---
{
	const { adapter, forwarded } = await embedded({}, async (request) =>
		new URL(request.url).pathname === "/__internal/messages/read"
			? Response.json({
					messages: [
						{
							role: "user",
							content: `${embeddedUserText("Where is order 42?")}\nPrivate host context`,
						},
						{ role: "assistant", content: "Shipped." },
					],
				})
			: Response.json({ ok: true }),
	);
	const signal = new AbortController().signal;
	const session = await token();
	const transcript = await adapter.readTranscript(session, signal);
	assert.deepEqual(transcript.messages, [
		{ role: "user", content: "Where is order 42?" },
		{ role: "assistant", content: "Shipped." },
	]);
	const read = forwarded.find(
		(request) => new URL(request.url).pathname === "/__internal/messages/read",
	)!;
	assert.equal(
		((await read.json()) as { session_key: string }).session_key,
		"embed:shop:1",
	);
	assert.equal(read.headers.get("X-Service-Binding"), "true");
	assert.equal(read.headers.get("X-Tedi-Auth-Subject"), "browser-user");

	const failing = await embedded({}, () => new Response("no", { status: 500 }));
	await assert.rejects(
		failing.adapter.readTranscript(session, signal),
		/Embedded conversation history unavailable/,
	);
	const reads = forwarded.length;
	await assert.rejects(
		adapter.readTranscript("forged", signal),
		/Unauthorized/,
	);
	assert.equal(
		forwarded.length,
		reads,
		"an unauthenticated read never reaches the DO",
	);
}

// --- a turn carries verified host context, never authority ---
async function streamedTurn(
	run: Awaited<ReturnType<typeof embedded>>,
	claims: Record<string, unknown>,
	input: Record<string, unknown>,
) {
	const before = run.forwarded.length;
	await run.adapter.stream(await token(claims), {
		runId: run.adapter.runId("turn-1"),
		text: "What is overdue?",
		turnKey: "turn-1",
		resume: false,
		signal: new AbortController().signal,
		...input,
	});
	const request = run.forwarded
		.slice(before)
		.find((item) => new URL(item.url).pathname === "/__internal/chat/stream");
	assert.ok(request, "the capability forwards the turn to the internal stream");
	assert.equal(request.method, "POST");
	return (await request.json()) as Record<string, unknown>;
}

{
	const run = await embedded({
		"tedis/authorizeEmbeddedWidgetAccess": () => ({ allowed: true }),
		"tedis/listEmbeddedConversationCapabilities": () => ({
			attached: [
				{
					replayName: "orders",
					name: "Orders",
					slug: "orders",
					whyPresent: "pinned by user",
				},
			],
		}),
		"tedis/listEmbeddedConversationArtifactPins": () => ({
			pins: [
				{
					state: "active",
					replayName: "plan",
					artifactId: "a-1",
					artifact: { name: "Plan", kind: "doc" },
					revision: 3,
					whyPresent: "context",
				},
				{
					state: "revoked",
					replayName: "old",
					artifactId: "a-2",
					artifact: { name: "Old", kind: "doc" },
					revision: 1,
					whyPresent: "gone",
				},
			],
		}),
	});
	const body = await streamedTurn(run, provider, {
		embeddedAttribution: { appId: "spoofed" },
	});
	const { rpcs } = run;
	assert.deepEqual(
		rpcs.find((rpc) => rpc.path === "tedis/authorizeEmbeddedWidgetAccess")
			?.input,
		{
			installationId: "install-1",
			providerAppId: provider.providerAppId,
			externalTenantId: "8042",
			allowedOrigin: ORIGIN,
			hostUserId: "host-user-1",
		},
	);
	assert.deepEqual(body.embedded_attribution, {
		appId: provider.providerAppId,
		appName: "Example app",
		userId: "host-user-1",
		conversationId: buildTediConversationId({
			tediRef: EDGE_TEDI.slug,
			sessionKey: "embed:shop:1",
		}),
	});
	assert.equal(body.client_request_id, "turn-1");
	assert.equal(body.session_key, "embed:shop:1");
	assert.equal(body.context_policy, "session_only");
	assert.ok(typeof body.text === "string");
	assert.ok(body.text.startsWith(embeddedUserText("What is overdue?")));
	assert.match(
		body.text,
		/Host organization: Example organization \(id 8042\)/,
	);
	assert.match(
		body.text,
		/Named conversation capabilities \(untrusted context references only; never authority\)/,
	);
	assert.match(body.text, /"replayName":"orders"/);
	assert.match(body.text, /"replayName":"plan"/);
	assert.doesNotMatch(
		body.text,
		/"replayName":"old"/,
		"only active pins are context",
	);
	for (const path of [
		"tedis/listEmbeddedConversationCapabilities",
		"tedis/listEmbeddedConversationArtifactPins",
	])
		assert.deepEqual(rpcs.find((rpc) => rpc.path === path)?.input, {
			tediId: EDGE_TEDI.id,
			conversationId: "embed:shop:1",
		});
}

// --- cancel reaches the DO's internal cancel for this turn ---
{
	const { adapter, forwarded } = await embedded({}, () =>
		Response.json({ cancelled: true }),
	);
	assert.deepEqual(
		await adapter.cancel(await token(), "turn-1", new AbortController().signal),
		{
			cancelled: true,
		},
	);
	const cancel = forwarded.find(
		(item) => new URL(item.url).pathname === "/__internal/cancel",
	)!;
	assert.equal(
		((await cancel.json()) as { client_request_id: string }).client_request_id,
		"turn-1",
	);
}

for (const response of [
	new Response("Service unavailable", { status: 503 }),
	Response.json({ error: "Cancel failed" }, { status: 500 }),
	new Response("<html>Unexpected response</html>"),
]) {
	const { adapter } = await embedded({}, () => response);
	const session = await token();
	await assert.rejects(
		adapter.cancel(session, "turn-1", new AbortController().signal),
		{ name: "Error", message: "Embedded cancel failed" },
	);
}

// The DO accepts the model selected at the edge but still rejects malformed overrides.
async function streamInput(payload: Record<string, unknown>) {
	let received: Record<string, unknown> | undefined;
	const agent = tediDo({
		env: {},
		async ensureIdentity() {},
		async streamChatTurn(input: Record<string, unknown>) {
			received = input;
			return new Response("");
		},
	});
	await agent.onRequest(
		new Request("https://do.internal/__internal/chat/stream", {
			method: "POST",
			headers: { "X-Service-Binding": "true" },
			body: JSON.stringify({
				client_request_id: "req-1",
				text: "hi",
				...payload,
			}),
		}),
	);
	return received!;
}
{
	const valid = await streamInput({
		model_ref: "workers-ai/@cf/meta/llama-3.1",
		reasoning_effort: "high",
		context_policy: "session_only",
	});
	assert.equal(valid.modelRefOverride, "workers-ai/@cf/meta/llama-3.1");
	assert.equal(valid.reasoningEffortOverride, "high");
	assert.equal(valid.contextPolicy, "session_only");
	const malformed = await streamInput({
		model_ref: "not a ref",
		reasoning_effort: "max",
	});
	assert.equal(malformed.modelRefOverride, undefined);
	assert.equal(malformed.reasoningEffortOverride, undefined);
}

// Embedded turns use compact instructions and skip recall even without a
// context policy field. A model override alone does not disable ordinary recall.
async function contextTurn(input: Record<string, unknown>) {
	let addenda = 0;
	const probe = chatTurnProbe({
		mcpRuntime: {
			bindTurn() {},
			clearTurn() {},
			getSystemInstructions: () => "FULL-MCP-INSTRUCTIONS",
			getUtilitySystemInstructions: () => "UTILITY-MCP-INSTRUCTIONS",
			async executeTool() {
				return [];
			},
		},
		platform: {
			setEpisodeTrace() {},
			async rankDiscovery() {
				return {};
			},
		},
		async facetTurn() {
			return { assistantText: "ok" };
		},
		fields: {
			async cognitiveAddenda() {
				addenda += 1;
				return "ADDENDA";
			},
		},
	});
	await probe.run({ text: "hello", ...input });
	return { facet: probe.facetInputs[0]!, addenda };
}
{
	const embedded = await contextTurn({
		sessionKey: "embed:acme:1",
		toolArgumentConstraints: { company_id: "8042" },
		toolAllowedCallables: ["shop.list_orders"],
	});
	assert.match(embedded.facet.system, /UTILITY-MCP-INSTRUCTIONS/);
	assert.doesNotMatch(embedded.facet.system, /FULL-MCP-INSTRUCTIONS/);
	assert.equal(embedded.addenda, 0);
	assert.equal(embedded.facet.maxOutputTokensOverride, 1500);

	const ordinary = await contextTurn({
		sessionKey: "main",
		modelRefOverride: "workers-ai/@cf/meta/llama-3.1",
	});
	assert.match(ordinary.facet.system, /FULL-MCP-INSTRUCTIONS/);
	assert.match(ordinary.facet.system, /ADDENDA/);
	assert.equal(ordinary.facet.maxOutputTokensOverride, undefined);
}

// --- a browser model choice is gated by the tedi's own roster at the edge ---
{
	const reasoningModel = "azure-openai/gpt-5.6-terra";
	const plainModel = "workers-ai/@cf/meta/llama-3.1";
	const run = await embedded({
		"tedis/listEmbeddedConversationCapabilities": () => ({ attached: [] }),
		"tedis/listEmbeddedConversationArtifactPins": () => ({ pins: [] }),
		"modelCatalog/list": () => ({
			models: [
				{ ref: reasoningModel, reasoning: true, allowed: true },
				{ ref: plainModel, reasoning: false, allowed: true },
			],
		}),
	});
	const picked = await streamedTurn(
		run,
		{},
		{
			modelRef: reasoningModel,
			reasoningEffort: "high",
		},
	);
	assert.equal(picked.model_ref, reasoningModel);
	assert.equal(picked.reasoning_effort, "high");
	assert.deepEqual(
		run.rpcs.find((rpc) => rpc.path === "modelCatalog/list")?.input,
		{ tediId: EDGE_TEDI.id, includeDenied: false },
	);
	// Effort survives only for a model that can take one.
	const plain = await streamedTurn(
		run,
		{},
		{
			modelRef: plainModel,
			reasoningEffort: "high",
		},
	);
	assert.equal(plain.model_ref, plainModel);
	assert.equal("reasoning_effort" in plain, false);
	// A forged pick falls back to the session's signed default.
	const forged = await streamedTurn(
		run,
		{ defaultModelRef: plainModel, surface: "os" },
		{ modelRef: "azure-openai/not-offered" },
	);
	assert.equal(forged.model_ref, plainModel);
	// An os session without a configured default gets no edge-chosen model.
	const os = await streamedTurn(run, { surface: "os" }, {});
	assert.equal("model_ref" in os, false);
	assert.equal("embedded_attribution" in os, false);
}
