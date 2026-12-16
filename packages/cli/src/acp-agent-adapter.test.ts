import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import { acpAgents } from "./acp-agents";
import { type AcpConnection } from "./acp-process";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";

function fixture(agent: keyof typeof acpAgents): AdapterFixture {
	let setups = 0;
	let sends = 0;
	let slow = false;
	let complete: (() => void) | undefined;
	const connection: AcpConnection = {
		async call(method) {
			if (method === "initialize")
				return { agentCapabilities: { loadSession: true } };
			if (method === "session/new") {
				setups++;
				if (slow) {
					slow = false;
					await Bun.sleep(15);
				}
				return { sessionId: "fixture", models: { currentModelId: "test" } };
			}
			if (method === "session/prompt") {
				sends++;
				return new Promise((resolve) => {
					complete = () => resolve({ stopReason: "end_turn" });
				});
			}
			throw new Error(`Unexpected call ${method}`);
		},
		notify(method) {
			if (method === "session/cancel") complete?.();
		},
		async stop() {},
	};
	const adapter = new AcpAgentAdapter(acpAgents[agent], {
		connect: () => connection,
		setupTimeoutMs: 10,
	});
	return {
		adapter,
		cwd: "/fictional",
		model: "test",
		timeoutSetup: () => {
			slow = true;
		},
		// ACP returns the prompt reply at terminal, not at delivery. Detaching before
		// that reply must keep the same running process, with no second prompt.
		loseSendReply() {},
		complete() {
			connection.onNotification?.("session/update", {
				sessionId: "fixture",
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Answer" },
				},
			});
			complete?.();
		},
		request(pending) {
			if (pending)
				void connection.onRequest?.("session/request_permission", {
					sessionId: "fixture",
				});
		},
		sends: () => sends,
		setups: () => setups,
	};
}

for (const agent of ["antigravity", "devin"] as const)
	adapterConformance(`${agent} ACP`, () => fixture(agent));

it("reuses the Antigravity executable while its version check leaves timers running", async () => {
	const directory = mkdtempSync(join(tmpdir(), "tedix-agy-"));
	try {
		const binary = join(directory, "agy");
		writeFileSync(
			binary,
			"#!/bin/sh\nfor i in 1 2 3 4 5 6 7 8 9 10; do\n" +
				'  if [ -f "$TEDIX_TEST_AGY_READY" ]; then echo 1.2.3; exit 0; fi\n' +
				"  /bin/sleep 0.1\ndone\nexit 1\n",
			{ mode: 0o700 },
		);
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
					import assert from "node:assert/strict";
					import { acpAgentRow } from "./acp-agents";
					import { antigravityStatus } from "./antigravity-config";
					let lookups = 0;
					Bun.which = () => { lookups++; return process.env.TEDIX_TEST_AGY; };
					assert.equal(acpAgentRow("antigravity").command, process.env.TEDIX_TEST_AGY);
					const ready = Bun.sleep(25).then(() => Bun.write(process.env.TEDIX_TEST_AGY_READY, ""));
					const status = await antigravityStatus();
					await ready;
					assert.equal(status.version, "1.2.3");
					assert.equal(acpAgentRow("antigravity").command, process.env.TEDIX_TEST_AGY);
					assert.equal(lookups, 1);
				`,
			],
			{
				cwd: import.meta.dir,
				env: {
					...process.env,
					ANTIGRAVITY_CONFIG_DIR: directory,
					TEDIX_TEST_AGY: binary,
					TEDIX_TEST_AGY_READY: join(directory, "ready"),
				},
				stderr: "pipe",
				timeout: 3_000,
			},
		);
		const [exitCode, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("probes ACP without authenticating or allocating a session", async () => {
	const calls: string[] = [];
	const adapter = new AcpAgentAdapter(
		{ ...acpAgents.devin, authMethods: ["test_auth"] },
		{
			connect: () => ({
				async call(method) {
					calls.push(method);
					return { authMethods: [{ id: "test_auth" }] };
				},
				notify() {},
				async stop() {
					calls.push("stop");
				},
			}),
		},
	);
	expect(await adapter.probe()).toEqual({
		installed: true,
		signedIn: null,
		models: null,
		quota: null,
	});
	expect(calls).toEqual(["initialize", "stop"]);
});

it("leaves a lost prompt delivery unknown and never replays it", async () => {
	let sends = 0;
	const connection: AcpConnection = {
		async call(method) {
			if (method === "initialize") return {};
			if (method === "session/new") return { sessionId: "uncertain" };
			sends++;
			throw new Error("connection lost after write");
		},
		notify() {},
		async stop() {},
	};
	const adapter = new AcpAgentAdapter(acpAgents.devin, {
		connect: () => connection,
	});
	const session = await adapter.openSession({
		cwd: "/fictional",
		settings: {},
	});
	await session.startTurn({ text: "brief", marker: "marker" });
	await Bun.sleep(0);
	expect(await session.recover("marker")).toBe("unknown");
	expect(sends).toBe(1);
	await adapter.shutdown();
});

it("publishes persisted usage once before a failed ACP turn", async () => {
	const connection: AcpConnection = {
		async call(method) {
			if (method === "initialize") return {};
			if (method === "session/new") return { sessionId: "fixture" };
			const error = new Error("ACP child exited");
			connection.onExit?.(error);
			throw error;
		},
		notify() {},
		async stop() {},
	};
	const reads: string[] = [];
	const adapter = new AcpAgentAdapter(acpAgents.devin, {
		connect: () => connection,
		async readUsage({ marker }) {
			reads.push(marker);
			return [
				{
					model: "test-model",
					input: 120,
					output: 20,
					cached: 12,
					cacheWrite: 0,
					reasoning: 0,
				},
			];
		},
	});
	try {
		const session = await adapter.openSession({
			cwd: "/fictional",
			settings: {},
		});
		await session.startTurn({ text: "brief", marker: "failed-turn" });
		const observed: unknown[] = [];
		for await (const event of session.events) {
			if (event.type === "usage" || event.type === "turn_terminal")
				observed.push(event);
			if (event.type === "turn_terminal") break;
		}
		expect(reads).toEqual(["failed-turn"]);
		expect(observed).toMatchObject([
			{ type: "usage", inputTokens: 120, outputTokens: 20 },
			{ type: "turn_terminal", status: "failed" },
		]);
	} finally {
		await adapter.shutdown();
	}
});
