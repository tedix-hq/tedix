/// <reference types="bun-types" />
import { expect, mock, test } from "bun:test";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { Session } from "electron";

mock.module("electron", () => ({ app: {}, dialog: {} }));
mock.module("./desktop-window-state", () => ({ windowState: {} }));
mock.module("./setup-runtime", () => ({
	saveSettings: () => {},
	settings: () => ({}),
}));

const { moveKey } = await import("./organization-keys");
const { osCall, OsCallError } = await import("./os-call");

const origin = "https://example.test";

function stubSession(replies: Record<string, Response>) {
	const fetch = mock(async (url: string | URL, _init?: RequestInit) => {
		const reply = replies[new URL(url).pathname];
		if (!reply) throw new Error(`Unexpected request: ${url}`);
		return reply;
	});
	return { fetch, session: { fetch } as unknown as Session };
}

test.each([
	["empty response", ""],
	["null payload", '{"json":null}'],
	["missing secret ID", '{"json":{}}'],
	["non-string secret ID", '{"json":{"id":42}}'],
])("moving a key rejects a 200 with %s", async (_label, body) => {
	const { fetch, session } = stubSession({
		"/api/rpc/secrets/set": new Response(body),
	});
	const move = moveKey(session, origin, "org_test", "openai", "test-key");

	await expect(move).rejects.toBeInstanceOf(OsCallError);
	await expect(move).rejects.toMatchObject({ code: "BAD_RESPONSE" });
	expect(fetch).toHaveBeenCalledTimes(1);
});

test("an empty provider-test reply cleans up the new secret", async () => {
	const { fetch, session } = stubSession({
		"/api/rpc/secrets/set": Response.json({ json: { id: "secret_test" } }),
		"/api/rpc/dispatcherHealth/testProviderKey": new Response(),
		"/api/rpc/secrets/delete": Response.json({ json: { success: true } }),
	});
	const move = moveKey(session, origin, "org_test", "openai", "test-key");

	await expect(move).rejects.toMatchObject({ code: "BAD_RESPONSE" });
	expect(fetch).toHaveBeenLastCalledWith(
		`${origin}/api/rpc/secrets/delete`,
		expect.objectContaining({
			body: JSON.stringify({
				json: { organizationId: "org_test", secretId: "secret_test" },
			}),
		}),
	);
});

test.each([
	["empty body", ""],
	["array payload", '{"json":[]}'],
])(
	"a policy-save reply with %s keeps the secret in case the policy was saved",
	async (_label, body) => {
		const { fetch, session } = stubSession({
			"/api/rpc/secrets/set": Response.json({ json: { id: "secret_test" } }),
			"/api/rpc/dispatcherHealth/testProviderKey": Response.json({
				json: { ok: true, model: null },
			}),
			"/api/rpc/dispatcherHealth/getRunnerPolicy": Response.json({
				json: { current: null, inherited: platformRunnerPolicy },
			}),
			"/api/rpc/dispatcherHealth/setRunnerPolicy": new Response(body),
		});

		await expect(
			moveKey(session, origin, "org_test", "openai", "test-key"),
		).rejects.toMatchObject({ code: "BAD_RESPONSE" });
		expect(fetch).toHaveBeenLastCalledWith(
			`${origin}/api/rpc/dispatcherHealth/setRunnerPolicy`,
			expect.anything(),
		);
	},
);

const page = "<!doctype html><title>503</title>upstream connect error";
const unreadable = "Tedix sent a reply that couldn’t be read. Try again.";

test.each([
	[
		"a 503 HTML page",
		new Response(page, { status: 503 }),
		"503",
		"Tedix is unavailable right now. Try again in a few minutes.",
	],
	["a 404 HTML page", new Response(page, { status: 404 }), "404", unreadable],
	[
		"200 malformed JSON",
		new Response('{"json":{"id":'),
		"BAD_RESPONSE",
		unreadable,
	],
	[
		"a server error message",
		Response.json(
			{ json: { code: "CONFLICT", message: "Read it again." } },
			{ status: 409 },
		),
		"CONFLICT",
		"Read it again.",
	],
])("a call answered with %s", async (_label, reply, code, message) => {
	const { session } = stubSession({ "/api/rpc/secrets/set": reply });

	await expect(
		osCall(session, origin, "secrets/set", {}),
	).rejects.toMatchObject({ code, message });
});
