import { afterAll, beforeAll, expect, it } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	adapterConformance,
	type AdapterFixture,
} from "../../agent-conformance.test-support";
import { loadThreadHost } from "../../thread-host";
import { agentProcess } from "../../agent-process";

type HostRow = {
	thread: {
		threadId: string;
		status: string;
		latestRunId: string | null;
		activeRunId: string | null;
		providerInstanceId: string;
		model: string;
		worktreePath: string;
		pendingRequestCount: number;
	};
	messages: Array<{ role: string; runId: string; text: string }>;
	error: null;
};
type HostData = { rows: Record<string, HostRow>; sends: number };
let fixture: AdapterFixture;
let directory: string;
let server: ReturnType<typeof Bun.serve>;
const previous = {
	home: process.env.T3CODE_HOME,
	cli: process.env.T3CODE_CLI_PATH,
};

// Provider caches belong to one host process, not to unrelated test fixtures,
// so the parent re-runs this file in a child process. A child must never spawn:
// any marker value selects the suite, because the child's import.meta.path can
// differ from the parent's (symlinked or realpath-ed checkout). The names must
// not start with TEDIX_: the test preload (test-env.ts) deletes those.
const CHILD_MARKER = "ADAPTER_CONFORMANCE_CHILD";
const SPAWN_DEPTH = "ADAPTER_CONFORMANCE_DEPTH";
if (process.env[CHILD_MARKER] !== undefined) {
	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), "agent-conformance-"));
		const statePath = join(directory, "state.json");
		const read = () => JSON.parse(readFileSync(statePath, "utf8")) as HostData;
		const write = (value: HostData) =>
			writeFileSync(statePath, JSON.stringify(value));
		write({ rows: {}, sends: 0 });
		const git = Bun.spawn(["git", "init", "-q", directory], {
			stdout: "ignore",
			stderr: "pipe",
		});
		if (await git.exited) throw new Error("Fixture repository setup failed");
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				if (server.upgrade(request, { data: undefined })) return;
				return new Response("upgrade", { status: 400 });
			},
			websocket: {
				message(socket, data) {
					const request = JSON.parse(String(data));
					if (request._tag !== "Request") return;
					if (request.tag === "orchestration.subscribeShell") {
						socket.send(
							JSON.stringify({
								_tag: "Chunk",
								requestId: request.id,
								values: [
									{
										kind: "snapshot",
										snapshot: {
											projects: [
												{ id: "project-test", workspaceRoot: directory },
											],
											threads: [],
										},
									},
								],
							}),
						);
						return;
					}
					let value: unknown = {};
					if (request.tag === "server.getConfig")
						value = {
							environment: { environmentId: "test-host", capabilities: {} },
							providers: [
								{
									instanceId: "test",
									installed: true,
									enabled: true,
									status: "ready",
									auth: { status: "authenticated" },
								},
							],
						};
					if (request.tag === "orchestration.launchThread") {
						const state = read();
						const p = request.payload;
						expect(p.runtimeMode).toBe("full-access");
						expect(p.workspaceStrategy).toEqual({
							type: "existing_worktree",
							worktreePath: realpathSync(directory),
						});
						state.rows[p.threadId] ??= {
							thread: {
								threadId: p.threadId,
								status: "idle",
								activeRunId: null,
								latestRunId: null,
								providerInstanceId: "test",
								model: "test",
								worktreePath: directory,
								pendingRequestCount: 0,
							},
							messages: [],
							error: null,
						};
						write(state);
					}
					if (request.tag === "orchestration.dispatchCommand") {
						const state = read();
						const row = state.rows[request.payload.threadId]!;
						row.thread.status = "interrupted";
						row.thread.activeRunId = null;
						write(state);
					}
					socket.send(
						JSON.stringify({
							_tag: "Exit",
							requestId: request.id,
							exit: { _tag: "Success", value },
						}),
					);
				},
			},
		});
		mkdirSync(join(directory, "userdata"));
		writeFileSync(
			join(directory, "userdata/server-runtime.json"),
			JSON.stringify({
				origin: `http://127.0.0.1:${server.port}`,
				serverVersion: "0.1.13",
			}),
		);
		const cli = join(directory, "host.js");
		writeFileSync(
			cli,
			`#!${process.execPath}
const fs = require('node:fs');
const root = ${JSON.stringify(directory)};
const file = root + '/state.json';
const args = process.argv.slice(2);
const flag = (name) => { const path = root + '/' + name; if (!fs.existsSync(path)) return false; fs.unlinkSync(path); return true; };
if (args[0] === '--version') {
 if (flag('timeout')) process.kill(process.pid, 'SIGKILL');
 console.log('t3 v0.1.13');
} else if (args[0] === 'auth') {
 console.log(JSON.stringify({ sessionId: 'fixture-session', token: 'fixture-bearer' }));
} else {
 const state = JSON.parse(fs.readFileSync(file, 'utf8'));
 if (args[1] === 'show') console.log(JSON.stringify(state.rows[args.at(-1)]));
 else if (args[1] === 'send') {
  const row = state.rows[args[3]];
  const text = fs.readFileSync(0, 'utf8');
  const runId = 'run:' + (++state.sends);
  row.thread.status = 'running'; row.thread.activeRunId = runId; row.thread.latestRunId = runId;
  row.messages.push({ role: 'user', runId, text });
  fs.writeFileSync(file, JSON.stringify(state));
  if (flag('lose-reply')) process.kill(process.pid, 'SIGKILL');
  console.log(JSON.stringify({ runId }));
 } else process.exit(1);
}
`,
		);
		chmodSync(cli, 0o700);
		process.env.T3CODE_HOME = directory;
		process.env.T3CODE_CLI_PATH = cli;
		fixture = {
			adapter: await loadThreadHost(),
			cwd: directory,
			model: "test/test",
			timeoutSetup: () => writeFileSync(join(directory, "timeout"), ""),
			loseSendReply: () => writeFileSync(join(directory, "lose-reply"), ""),
			complete() {
				const state = read();
				for (const row of Object.values(state.rows))
					if (row.thread.activeRunId) {
						row.messages.push({
							role: "assistant",
							runId: row.thread.activeRunId,
							text: "Answer",
						});
						row.thread.status = "completed";
						row.thread.activeRunId = null;
					}
				write(state);
			},
			request(pending) {
				const state = read();
				for (const row of Object.values(state.rows))
					if (row.thread.activeRunId) {
						row.thread.pendingRequestCount = pending ? 1 : 0;
						row.thread.status = pending ? "waiting" : "running";
					}
				write(state);
			},
			sends: () => read().sends,
			setups: () => Object.keys(read().rows).length,
		};
	});

	afterAll(() => {
		server?.stop(true);
		if (previous.home === undefined) delete process.env.T3CODE_HOME;
		else process.env.T3CODE_HOME = previous.home;
		if (previous.cli === undefined) delete process.env.T3CODE_CLI_PATH;
		else process.env.T3CODE_CLI_PATH = previous.cli;
		if (directory) rmSync(directory, { recursive: true, force: true });
	});

	adapterConformance("thread-host", () => fixture);
} else {
	it("runs thread-host conformance in its own host process", async () => {
		// Second guard in case only the marker is lost: a spawned file never spawns.
		const depth = Number(process.env[SPAWN_DEPTH] ?? 0);
		if (depth > 0)
			throw new Error(`${CHILD_MARKER} was lost in a spawned conformance run`);
		// The child's timeout kills its whole process group before bun's test
		// timeout can abandon it.
		const result = await agentProcess(
			process.execPath,
			["test", import.meta.path],
			{
				env: {
					...process.env,
					[CHILD_MARKER]: import.meta.path,
					[SPAWN_DEPTH]: String(depth + 1),
				},
				timeoutMs: 20_000,
			},
		);
		process.stderr.write(result.stdout + result.stderr);
		if (result.error) throw result.error;
		expect(result.status).toBe(0);
	}, 30_000);
}
