import assert from "node:assert/strict";
import {
	createPersonalAgentClient,
	generatePersonalAgentSigningKey,
	type PersonalAgentClient,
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

// Hidden unless the tedi's Poppy identity is enabled.
assert.deepEqual(createPoppyAgentAiTools({ ...base, enabled: undefined }), {});
assert.deepEqual(createPoppyAgentAiTools({ ...base, enabled: false }), {});

const calls: { url: string; method: string; headers: Headers }[] = [];
let client: PersonalAgentClient;
const fetchFn = async (url: string, init?: RequestInit) => {
	if (url === `${company}/.well-known/poppy.json`)
		return Response.json(discoveryDocument);
	const bare = url.split("?")[0]!;
	if (
		bare === mcpUrl ||
		bare === tasksUrl ||
		bare === agentUrl ||
		bare.startsWith(`${agentUrl}/`)
	) {
		calls.push({
			url,
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
		});
		return Response.json({ ok: true });
	}
	return new Response("not found", { status: 404 });
};

const privateJwk = await generatePersonalAgentSigningKey();
client = createPersonalAgentClient({
	clientId,
	jwksUri,
	signingKey: privateJwk,
	clientName: "amber-otter",
	fetchFn,
});

const tools = createPoppyAgentAiTools({
	...base,
	loadClient: async () => client,
});
assert.deepEqual(Object.keys(tools).sort(), [
	POPPY_CALL_TOOL_NAME,
	POPPY_DISCOVER_TOOL_NAME,
]);

type ToolExecute = (
	input: Record<string, unknown>,
	options: { toolCallId: string; messages: []; abortSignal?: AbortSignal },
) => Promise<Record<string, unknown>>;
const run = (name: string, input: Record<string, unknown>) =>
	(tools[name]!.execute as unknown as ToolExecute)(input, {
		toolCallId: `call-${name}`,
		messages: [],
	});

// Disabled key material reads as not_configured, not a crash.
const noKey = createPoppyAgentAiTools({
	...base,
	loadClient: async () => null,
});
const noKeyResult = (await (
	noKey[POPPY_DISCOVER_TOOL_NAME]!.execute as unknown as ToolExecute
)({ company: "company.example" }, { toolCallId: "c", messages: [] })) as {
	status: string;
};
assert.equal(noKeyResult.status, "not_configured");

const discovery = (await run(POPPY_DISCOVER_TOOL_NAME, {
	company: "company.example",
})) as {
	status: string;
	protocolVersion: string;
	audience: string;
	endpoints: Record<string, boolean>;
	document: string;
};
assert.equal(discovery.status, "ok");
assert.equal(discovery.protocolVersion, "1.0");
assert.equal(discovery.audience, "https://company.example");
assert.deepEqual(discovery.endpoints, {
	mcp: true,
	conversations: true,
	tasks: true,
});
assert.ok(discovery.document.includes("company.example"));

const mcpCall = (await run(POPPY_CALL_TOOL_NAME, {
	company: "company.example",
	surface: "mcp",
})) as {
	signed: boolean;
	status: number;
	host: string;
	endpoint: string;
	path: string;
	body: string;
};
assert.equal(mcpCall.signed, true);
assert.equal(mcpCall.status, 200);
assert.equal(mcpCall.host, "company.example");
assert.equal(mcpCall.endpoint, "mcp");
assert.equal(mcpCall.path, "/api/mcp");

const conversationsCall = (await run(POPPY_CALL_TOOL_NAME, {
	company: "company.example",
	surface: "conversations",
	text: "Look up the blue widget.",
})) as { status: number; host: string; endpoint: string };
assert.equal(conversationsCall.status, 200);
assert.equal(conversationsCall.endpoint, "conversations");
// The company agent's reply arrives on the long poll or on the events path.
const eventsCall = (await run(POPPY_CALL_TOOL_NAME, {
	company: "company.example",
	surface: "conversations",
	// Models send POST here; reading replies must still be a GET of events.
	method: "POST",
	conversationId: "conv-1",
})) as { status: number };
assert.equal(eventsCall.status, 200);

assert.equal(calls.length, 3);
assert.equal(calls[0]!.url, mcpUrl);
assert.equal(calls[1]!.url, `${agentUrl}?wait=25`);
assert.equal(calls[1]!.method, "POST");
assert.equal(calls[2]!.url, `${agentUrl}/conv-1/events?wait=25`);
assert.equal(calls[2]!.method, "GET");
assert.equal(calls[0]!.headers.get("Poppy-Version"), "1.0");
// A Streamable HTTP MCP door answers 406 without both media types.
assert.equal(
	calls[0]!.headers.get("Accept"),
	"application/json, text/event-stream",
);

// The session the tool sent verifies under the existing Poppy verifier when
// the company resolves the tedi's hosted client metadata and JWKS.
const verifierFetch = async (url: string, init?: RequestInit) => {
	if (url === clientId) return Response.json(await client.clientMetadata());
	if (url === jwksUri) return Response.json(await client.jwks());
	return new Response("not found", { status: 404 });
};
const verify = createPersonalAgentSessionVerifier({
	fetchFn: verifierFetch,
});
for (const call of calls) {
	const token = call.headers.get("Poppy-Session");
	assert.ok(token);
	const session = await verify({
		request: new Request(call.url, {
			method: call.method,
			headers: {
				"Poppy-Version": "1.0",
				"Poppy-Session": token,
			},
		}),
		audience: "https://company.example",
	});
	assert.equal(session.clientId, clientId);
	assert.equal(session.userId, "tedi:amber-otter");
	assert.equal(session.agentId, "tedi:tedi-1");
}

function callWithEndpoint(
	fetchEndpoint: (signal: AbortSignal) => Promise<Response> | Response,
	abortSignal?: AbortSignal,
) {
	const client = createPersonalAgentClient({
		clientId,
		signingKey: privateJwk,
		fetchFn: async (url, init) => {
			if (url === `${company}/.well-known/poppy.json`)
				return Response.json(discoveryDocument);
			assert.equal(url, mcpUrl);
			assert.ok(init?.signal);
			return fetchEndpoint(init.signal);
		},
	});
	const tools = createPoppyAgentAiTools({
		...base,
		loadClient: async () => client,
	});
	return (tools[POPPY_CALL_TOOL_NAME]!.execute as unknown as ToolExecute)(
		{ company, surface: "mcp" },
		{ toolCallId: "bounded-call", messages: [], abortSignal },
	);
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
	// Shorten the real deadline so a hung endpoint doesn't cost 30 s in tests.
	const timeout = AbortSignal.timeout;
	const timer = setTimeout(() => {}, 2_000);
	AbortSignal.timeout = (ms) => {
		assert.equal(ms, 30_000);
		return timeout(250);
	};
	try {
		let requested = false;
		const result = await callWithEndpoint((signal) => {
			requested = true;
			return new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
		});
		assert.equal(requested, true);
		assert.deepEqual(result, { status: "error", code: "timeout" });
	} finally {
		AbortSignal.timeout = timeout;
		clearTimeout(timer);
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
