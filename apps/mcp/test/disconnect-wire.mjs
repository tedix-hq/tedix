import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { compatibilityDate, compatibilityFlags } from "../cloudflare.config.ts";

const apiConfig = Bun.JSONC.parse(
	await Bun.file(new URL("../../api/wrangler.jsonc", import.meta.url)).text(),
);
const requestSignalFlag = "enable_request_signal";
const apiFlags = apiConfig.compatibility_flags.filter(
	(flag) => flag !== requestSignalFlag,
);
const require = createRequire(import.meta.resolve("@cloudflare/vitest-plugin"));
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const build = await Bun.build({
	entrypoints: [
		fileURLToPath(new URL("fixtures/disconnect.ts", import.meta.url)),
	],
	external: ["cloudflare:*", "node:*"],
	write: false,
});
assert.ok(build.success, build.logs.join("\n"));
const script = await build.outputs[0].text();
const runtime = new Miniflare(
	convertV4MiniflareOptions({
		workers: [false, true].flatMap((apiSignalEnabled) => [
			{
				name: `gateway-${apiSignalEnabled}`,
				modules: true,
				script,
				compatibilityDate,
				compatibilityFlags,
				serviceBindings: {
					API_SERVICE: { name: `api-${apiSignalEnabled}`, entrypoint: "Api" },
				},
				bindings: { API_URL: "https://api" },
				unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }],
			},
			{
				name: `api-${apiSignalEnabled}`,
				modules: true,
				script,
				compatibilityDate: apiConfig.compatibility_date,
				compatibilityFlags: [
					...apiFlags,
					apiSignalEnabled ? requestSignalFlag : "disable_request_signal",
				],
			},
		]),
	}),
);

async function verifyDisconnect(apiSignalEnabled, run) {
	const url = await runtime.unsafeGetDirectURL(`gateway-${apiSignalEnabled}`);
	const client = createConnection(Number(url.port), url.hostname);
	try {
		await once(client, "connect");
		let received = "";
		client.on("data", (data) => {
			received += data.toString();
		});
		const body = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "read_slow",
				arguments: {},
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		});
		client.write(
			[
				`POST /mcp?run=${run} HTTP/1.1`,
				"Host: fixture.invalid",
				"Authorization: Bearer fixture-read-scope",
				"Accept: application/json, text/event-stream",
				"Content-Type: application/json",
				`Content-Length: ${Buffer.byteLength(body)}`,
				"MCP-Protocol-Version: 2026-07-28",
				"Mcp-Method: tools/call",
				"Mcp-Name: read_slow",
				"",
				body,
			].join("\r\n"),
		);
		const observe = async () =>
			(
				await fetch(new URL(`/observe?run=${run}`, url), {
					headers: { Authorization: "Bearer fixture-read-scope" },
				})
			).json();
		const started = Date.now() + 4_000;
		while (Date.now() < started) {
			const state = await observe();
			if (
				state.api === "started" &&
				(run === "before-notification" ||
					received.includes("notifications/progress"))
			)
				break;
			await delay(20);
		}
		assert.equal((await observe()).api, "started");
		if (run === "before-notification") assert.equal(received, "");
		else {
			assert.match(received, /text\/event-stream/);
			assert.match(received, /notifications\/progress/);
		}
		const closed = once(client, "close");
		client.resetAndDestroy();
		await closed;

		const expectedApiState = apiSignalEnabled ? "aborted" : "timed out";
		const deadline = Date.now() + 7_000;
		let state = await observe();
		while (
			Date.now() < deadline &&
			!(state.api === expectedApiState && state.gateway.includes("RPC aborted"))
		) {
			await delay(20);
			state = await observe();
		}
		assert.equal(
			state.api,
			expectedApiState,
			`${run}: ${JSON.stringify(state)}`,
		);
		for (const event of ["request aborted", "handler aborted", "RPC aborted"])
			assert.ok(state.gateway.includes(event), JSON.stringify(state));
		assert.ok(!state.gateway.includes("RPC completed"));
		console.log(
			`${run}: gateway, handler and RPC aborted; API ${state.api} (request signal ${apiSignalEnabled ? "enabled" : "disabled"})`,
		);
	} finally {
		client.destroy();
	}
}

try {
	const results = await Promise.allSettled(
		[false, true].flatMap((enabled) =>
			["before-notification", "after-notification"].map((run) =>
				verifyDisconnect(enabled, run),
			),
		),
	);
	const errors = results.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (errors.length) throw new AggregateError(errors, "TCP disconnect");
} finally {
	await runtime.dispose();
}
