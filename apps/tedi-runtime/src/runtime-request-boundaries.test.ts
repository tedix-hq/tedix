import assert from "node:assert/strict";
import { tediDo } from "../test/tedi-do";

const request = (path: string, method = "POST", body?: string) =>
	new Request(`https://runtime.example${path}`, { method, body });
// An internal route reached on a trusted hop; `do-internal-caller.test.ts`
// proves the DO refuses it without the marker.
const internal = (path: string, method = "POST", body?: string) =>
	new Request(`https://runtime.example${path}`, {
		method,
		headers: { "X-Service-Binding": "true" },
		body,
	});

{
	let touched = false;
	const agent = tediDo({
		async ensureIdentity() {
			touched = true;
		},
	});
	assert.equal(
		(await agent.onRequest(request("/__internal/steer-run"))).status,
		403,
	);
	assert.equal(
		(await agent.onRequest(internal("/__internal/steer-run", "POST", "{}")))
			.status,
		400,
	);
	assert.equal(touched, false);
}

{
	const calls: string[] = [];
	const agent = tediDo({
		state: { tediId: "tedi-example" },
		async ensureIdentity() {
			calls.push("identity");
		},
		async subAgent(_facet: unknown, name: string) {
			calls.push(name);
			return { historyMessages: async () => [{ id: "message-example" }] };
		},
	});
	assert.equal((await agent.onRequest(request("/get-messages"))).status, 405);
	assert.deepEqual(calls, []);
	assert.equal(
		(await agent.onRequest(request("/get-messages", "GET"))).status,
		403,
	);
	assert.deepEqual(calls.splice(0), ["identity"]);
	const authenticated = new Request(
		"https://runtime.example/get-messages?sessionKey=chat:example",
		{
			headers: {
				"X-Tedi-Auth-Subject": "owner-example",
				"X-Tedi-Auth-TediId": "tedi-example",
			},
		},
	);
	assert.deepEqual(await (await agent.onRequest(authenticated)).json(), [
		{ id: "message-example" },
	]);
	assert.deepEqual(calls, ["identity", "chat_example"]);
}

{
	const calls: string[] = [];
	const agent = tediDo({
		async ensureIdentity() {
			calls.push("identity");
		},
		async nativeTelegram() {
			calls.push("telegram");
			return null;
		},
	});
	assert.equal(
		(await agent.onRequest(request("/webhooks/telegram", "GET"))).status,
		405,
	);
	assert.deepEqual(calls, []);
	assert.equal(
		(await agent.onRequest(request("/webhooks/telegram"))).status,
		404,
	);
	assert.deepEqual(calls, ["identity", "telegram"]);
	agent.nativeTelegram = async () => ({
		handleRequest: async (received: Request) => {
			assert.equal(received, incoming);
			return new Response("handled", { status: 202 });
		},
	});
	const incoming = request("/webhooks/telegram");
	assert.equal(await (await agent.onRequest(incoming)).text(), "handled");
}

{
	const calls: string[] = [];
	const agent = tediDo({
		state: { tediId: "tedi-example", governanceLoadedAt: 12 },
		runtimeConfigCache: { invalidate: () => calls.push("invalidate") },
		setState(state: unknown) {
			calls.push("state");
			this.state = state;
		},
	});
	assert.equal(
		(await agent.onRequest(internal("/__internal/config/refresh", "GET")))
			.status,
		405,
	);
	assert.deepEqual(calls, []);
	assert.deepEqual(
		await (
			await agent.onRequest(internal("/__internal/config/refresh"))
		).json(),
		{ ok: true },
	);
	assert.deepEqual(calls, ["invalidate", "state"]);
	assert.equal(agent.state.governanceLoadedAt, 0);
	assert.equal(agent.state.tediId, "tedi-example");
}

{
	const agent = tediDo({ env: {}, async ensureIdentity() {} });
	for (const path of [
		"/__admin/force-compact",
		"/__internal/browser/takeover-status",
		"/__internal/browser/login-session",
	]) {
		assert.equal((await agent.onRequest(request(path))).status, 403, path);
	}
	for (const [path, body, error] of [
		["/__internal/chat/stream", "{", "invalid_json"],
		["/__internal/chat/stream", "{}", "client_request_id is required"],
		["/__internal/inject", "{", "invalid_json"],
		["/__internal/inject", "{}", "text is required"],
		[
			"/__internal/inject",
			'{"text":"hello"}',
			"client_request_id (or message_id / idempotency_key) is required",
		],
	]) {
		const response = await agent.onRequest(internal(path!, "POST", body));
		assert.equal(response.status, 400);
		assert.equal(((await response.json()) as { error: string }).error, error);
	}
}

{
	const agent = tediDo({ async ensureIdentity() {} });
	for (const path of [
		"/__internal/chat/stream",
		"/__internal/page-tool/result",
		"/__internal/chat/warm",
		"/__internal/inject",
		"/__internal/mesh/inject",
		"/__internal/messages/read",
	]) {
		for (const body of ["null", "[]", '"text"', "42", "true"]) {
			const response = await agent.onRequest(internal(path, "POST", body));
			assert.equal(response.status, 400, `${path} with ${body}`);
		}
	}
}

{
	const agent = tediDo({ env: {} });
	for (const [path, invalidBody] of [
		["/__internal/browser/takeover-status", '{"approvalRequestId":"invalid"}'],
		["/__internal/browser/login-session", '{"action":"invalid"}'],
	] as const) {
		for (const [body, error] of [
			["not-json", "invalid_json"],
			["null", "invalid_body"],
			[invalidBody, "invalid_body"],
		]) {
			const label = `${path} with ${body}`;
			const response = await agent.onRequest(internal(path, "POST", body));
			assert.equal(response.status, 400, label);
			const data = (await response.json()) as {
				error: string;
				message: string;
			};
			assert.equal(data.error, error, label);
			assert.ok(typeof data.message === "string" && data.message.length, label);
		}
	}
}

{
	const sessionKey = "chat:example";
	const turns = Array.from({ length: 205 }, (_, index) => ({
		role: "user",
		content: `message ${index}`,
		sessionKey,
		ts: index,
	}));
	const agent = tediDo({
		async ensureIdentity() {},
		sessionRepo: { listTurns: () => turns },
	});

	for (const [limit, expected] of [
		[0, 1],
		[-5, 1],
		[10000, 200],
		[2.9, 2],
		[undefined, 50],
		["20", 50],
	] as const) {
		const response = await agent.onRequest(
			internal(
				"/__internal/messages/read",
				"POST",
				JSON.stringify({ session_key: sessionKey, limit }),
			),
		);
		assert.equal(response.status, 200);
		const result = (await response.json()) as {
			messages: { content: string }[];
		};
		assert.deepEqual(
			result.messages.map((message) => message.content),
			turns.slice(-expected).map((turn) => turn.content),
			`limit ${limit}`,
		);
	}
}

{
	const agent = tediDo({ env: {}, async ensureIdentity() {} });
	for (const path of [
		"/__admin/durable-code/resolve",
		"/__admin/workflow-restart",
		"/__internal/cm-session/authorize",
		"/__internal/cm-session/revoke",
		"/__internal/repo-commit/drain",
		"/__internal/cm-executions/resume",
	]) {
		for (const body of ["null", "[]"]) {
			const response = await agent.onRequest(internal(path, "POST", body));
			assert.equal(response.status, 400, `${path} with ${body}`);
			assert.deepEqual(
				await response.json(),
				{
					ok: false,
					error: "invalid_json",
				},
				`${path} with ${body}`,
			);
		}
	}

	for (const [path, body, error] of [
		[
			"/__admin/durable-code/resolve",
			'{"executionId":42,"decision":"reject"}',
			"executionId and decision are required",
		],
		["/__admin/workflow-restart", '{"workflowId":42}', "workflowId required"],
		[
			"/__internal/cm-session/authorize",
			'{"sessionKey":42}',
			"sessionKey is required",
		],
		[
			"/__internal/cm-session/authorize",
			'{"sessionKey":"chat:example","authorized_by":42}',
			"authorized_by must be a string",
		],
		[
			"/__internal/cm-executions/resume",
			'{"execution_id":42}',
			"execution_id is required",
		],
	] as const) {
		const response = await agent.onRequest(internal(path, "POST", body));
		assert.equal(response.status, 400, path);
		assert.deepEqual(await response.json(), { ok: false, error }, path);
	}
}
