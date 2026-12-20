import assert from "node:assert/strict";
import {
	createPersonalAgentClient,
	generatePersonalAgentSigningKey,
} from "@tedix/auth/personal-agent-client";
import { createPersonalAgentSessionVerifier } from "@tedix/auth/personal-agent-session";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	createPoppyAgentAiTools,
	POPPY_CALL_TOOL_NAME,
	POPPY_DISCOVER_TOOL_NAME,
} from "./poppy-agent-tools";

const clientId = "https://api.tedix.test/poppy-agent/amber-otter/client.json";
const jwksUri = "https://api.tedix.test/poppy-agent/amber-otter/jwks.json";
const company = "https://company.example";
const mcpUrl = "https://company.example/api/mcp";
const agentUrl = "https://company.example/api/poppy";
const tasksUrl = "https://company.example/api/tasks";

const discoveryDocument = {
	protocol_version: "1.0",
	organization: { name: "Example Company", domain: "company.example" },
	auth: { disabled: true },
	agent: {
		protocols: [
			{
				type: "poppy",
				endpoint: agentUrl,
				description: "Company agent",
			},
		],
	},
	apis: [{ type: "mcp", url: mcpUrl, description: "Shared work" }],
	tasks: { endpoint: tasksUrl },
};

const base = {
	enabled: true,
	db: {} as never,
	masterKey: undefined,
	apiBaseUrl: "https://api.tedix.test",
	tediId: "tedi-1",
	slug: "amber-otter",
};

for (const enabled of [undefined, false]) {
	assert.deepEqual(createPoppyAgentAiTools({ ...base, enabled }), {});
}

type ToolExecute = (
	input: Record<string, unknown>,
	options: { toolCallId: string; messages: []; abortSignal?: AbortSignal },
) => Promise<Record<string, unknown>>;

function runner(tools: ReturnType<typeof createPoppyAgentAiTools>) {
	return (
		name: string,
		input: Record<string, unknown>,
		abortSignal?: AbortSignal,
	) =>
		(tools[name]!.execute as unknown as ToolExecute)(
			{ company: "company.example", ...input },
			{ toolCallId: `call-${name}`, messages: [], abortSignal },
		);
}

const noKey = runner(createPoppyAgentAiTools(base));
assert.equal(
	(await noKey(POPPY_DISCOVER_TOOL_NAME, {})).status,
	"not_configured",
);

const signingKey = await generatePersonalAgentSigningKey();
function fixture(
	fetchEndpoint: (
		url: string,
		init?: RequestInit,
	) => Response | Promise<Response>,
) {
	const client = createPersonalAgentClient({
		clientId,
		jwksUri,
		signingKey,
		clientName: base.slug,
		fetchFn: async (url, init) =>
			url === `${company}/.well-known/poppy.json`
				? Response.json(discoveryDocument)
				: fetchEndpoint(url, init),
	});
	const run = runner(
		createPoppyAgentAiTools({ ...base, loadClient: async () => client }),
	);
	return { client, run };
}

const calls: Request[] = [];
const { client, run } = fixture((url, init) => {
	calls.push(new Request(url, init));
	return Response.json({ ok: true });
});

const discovery = await run(POPPY_DISCOVER_TOOL_NAME, {});
assert.deepEqual(discovery.endpoints, {
	mcp: true,
	conversations: true,
	tasks: true,
});
assert.match(
	String(discovery.document),
	/^<<<external_poppy_discover>>>\n[^\n]*company\.example[^\n]*\n<<<end_external_poppy_discover>>>$/,
);

await run(POPPY_CALL_TOOL_NAME, { surface: "mcp" });
await run(POPPY_CALL_TOOL_NAME, {
	surface: "conversations",
	text: "Look up the blue widget.",
});
// A conversation reply is read with GET even when the model requests POST.
await run(POPPY_CALL_TOOL_NAME, {
	surface: "conversations",
	method: "POST",
	conversationId: "conv-1",
});

assert.deepEqual(
	calls.map(({ method, url }) => [method, url]),
	[
		["POST", mcpUrl],
		["POST", `${agentUrl}?wait=25`],
		["GET", `${agentUrl}/conv-1/events?wait=25`],
	],
);
assert.equal(
	calls[0]!.headers.get("Accept"),
	"application/json, text/event-stream",
);

const verify = createPersonalAgentSessionVerifier({
	fetchFn: async (url) => {
		if (url === clientId) return Response.json(await client.clientMetadata());
		if (url === jwksUri) return Response.json(await client.jwks());
		return new Response("not found", { status: 404 });
	},
});
for (const request of calls) {
	const session = await verify({ request, audience: company });
	assert.equal(session.clientId, clientId);
	assert.equal(session.userId, "tedi:amber-otter");
	assert.equal(session.agentId, "tedi:tedi-1");
}

function callWithEndpoint(
	fetchEndpoint: (signal: AbortSignal) => Promise<Response> | Response,
	abortSignal?: AbortSignal,
) {
	const { run } = fixture((url, init) => {
		assert.equal(url, mcpUrl);
		assert.ok(init?.signal);
		return fetchEndpoint(init.signal);
	});
	return run(POPPY_CALL_TOOL_NAME, { surface: "mcp" }, abortSignal);
}

{
	// The stream could deliver 4 MiB; there should only be two reads.
	const chunk = new Uint8Array(4_096).fill(97);
	let pulls = 0;
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (pulls++ === 1_024) controller.close();
				else controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	const result = await callWithEndpoint(() => new Response(body));
	assert.equal(
		result.body,
		wrapUntrustedInput(`${"a".repeat(8_000)}…`, POPPY_CALL_TOOL_NAME),
	);
	assert.equal(pulls, 2);
	assert.equal(cancelled, true);
}

{
	// Fire the deadline once the endpoint is waiting for cancellation.
	const deadline = new AbortController();
	const timeout = AbortSignal.timeout;
	AbortSignal.timeout = (ms) => {
		assert.equal(ms, 30_000);
		return deadline.signal;
	};
	try {
		const result = await callWithEndpoint(
			(signal) =>
				new Promise((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
					deadline.abort(new DOMException("Deadline elapsed", "TimeoutError"));
				}),
		);
		assert.deepEqual(result, { status: "error", code: "timeout" });
	} finally {
		AbortSignal.timeout = timeout;
	}
}

{
	// A response that sends headers but never finishes must also stop on abort.
	const abort = new AbortController();
	let cancelled = false;
	const result = await callWithEndpoint(
		() =>
			new Response(
				new ReadableStream(
					{
						pull() {
							abort.abort();
						},
						cancel() {
							cancelled = true;
						},
					},
					{ highWaterMark: 0 },
				),
			),
		abort.signal,
	);
	assert.deepEqual(result, { status: "error", code: "aborted" });
	assert.equal(cancelled, true);
}
