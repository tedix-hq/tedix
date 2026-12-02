import { afterAll, beforeAll } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AgentAdapter,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import { AgentEvents } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import threadHost from "./integrations/t3-code/thread-host-adapter";

function fakeFixture(): AdapterFixture {
	const rows = new Map<
		string,
		{ snapshot: AgentSessionSnapshot; events?: AgentEvents; running: boolean }
	>();
	let timeout = false;
	let lostReply = false;
	let sends = 0;
	const adapter: AgentAdapter = {
		capabilities: () => ({
			resume: "native",
			interrupt: true,
			steering: false,
			longLivedProcess: true,
			pushesStatus: true,
			terminalStatusQuality: "strong",
			approvals: true,
		}),
		probe: async () => ({
			installed: true,
			signedIn: true,
			models: ["test"],
			quota: null,
		}),
		async openSession(options) {
			const sessionId = options.resume?.sessionId ?? options.setupId!;
			let row = rows.get(sessionId);
			if (!row) {
				row = {
					snapshot: {
						version: 1,
						sessionId,
						cwd: options.cwd,
						model: options.model,
						settings: options.settings,
					},
					running: false,
				};
				rows.set(sessionId, row);
			}
			if (timeout) {
				timeout = false;
				throw new AgentUnavailable("Setup timed out after allocation");
			}
			const record = row;
			const events = new AgentEvents();
			record.events = events;
			const snapshot = structuredClone(options.resume ?? record.snapshot);
			const session: AgentSession = {
				events,
				async startTurn({ marker }) {
					if (record.running) throw new Error("Steering unsupported");
					sends++;
					snapshot.pending = { marker, turnId: `turn-${sends}` };
					record.snapshot = structuredClone(snapshot);
					record.running = true;
					events.push({
						type: "turn_started",
						marker,
						turnId: snapshot.pending.turnId!,
					});
					if (lostReply) {
						lostReply = false;
						throw new AgentUnavailable("Send reply lost");
					}
				},
				async recover(marker) {
					if (record.snapshot.pending?.marker !== marker) return "unknown";
					snapshot.pending = { ...record.snapshot.pending };
					return "delivered";
				},
				snapshot: () => structuredClone(snapshot),
				async interrupt() {
					record.running = false;
					events.push({
						type: "turn_terminal",
						turnId: snapshot.pending!.turnId!,
						status: "interrupted",
					});
				},
				async close() {
					events.end();
					record.events = undefined;
				},
			};
			return session;
		},
	};
	return {
		adapter,
		cwd: "/fictional",
		model: "test",
		timeoutSetup: () => {
			timeout = true;
		},
		loseSendReply: () => {
			lostReply = true;
		},
		complete() {
			for (const row of rows.values())
				if (row.running) {
					row.running = false;
					const turnId = row.snapshot.pending!.turnId!;
					row.events?.push({
						type: "message",
						turnId,
						role: "assistant",
						text: "Answer",
					});
					row.events?.push({
						type: "turn_terminal",
						turnId,
						status: "completed",
					});
				}
		},
		request(pending) {
			for (const row of rows.values())
				if (row.running)
					row.events?.push({
						type: "request",
						turnId: row.snapshot.pending!.turnId!,
						id: "provider-request",
						status: pending ? "pending" : "resolved",
					});
		},
		sends: () => sends,
		setups: () => rows.size,
	};
}

adapterConformance("fake", fakeFixture);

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
		adapter: threadHost,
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
