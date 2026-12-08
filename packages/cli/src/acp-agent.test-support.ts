import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "./agent-adapter";
import type { AdapterFixture } from "./agent-conformance.test-support";

const started = new Set<string>();

/**
 * Kills every fictional agent process started since the last call. Call it in
 * afterEach before removing the agents' directories: a setup timeout or a test
 * that never shuts its adapter down otherwise leaves `<dir>/<name> acp` running.
 */
export function stopFictionalAcpAgents() {
	for (const dir of [...started]) {
		started.delete(dir);
		let pids: string[];
		try {
			pids = readFileSync(join(dir, "pids"), "utf8").split("\n");
		} catch {
			continue;
		}
		for (const pid of pids.map(Number).filter((pid) => pid > 0))
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* Already exited. */
			}
	}
}

export interface FictionalAcpAgent {
	executable: string;
	calls(): Array<{ method: string; params: Record<string, unknown> }>;
	count(name: "setups" | "sends"): number;
	/** Saves a session as if an earlier process had created it. */
	seed(sessionId: string): void;
}

/**
 * A fictional ACP agent CLI. Each process serves `acp` over stdio and keeps
 * sessions in `dir`, so a later process can load them and replay prompts.
 * Without `turn`, a prompt waits until the test appends to `complete`.
 * `turn` is a function body with `update`, `reply`, `fail`, `request`, `text`.
 */
export function fictionalAcpAgent(
	dir: string,
	options: {
		name: string;
		sessionIds?: string[];
		authMethods?: string[];
		turn?: string;
	},
): FictionalAcpAgent {
	const executable = join(dir, options.name);
	started.add(dir);
	writeFileSync(
		executable,
		`#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const file = (name) => ${JSON.stringify(dir)} + '/' + name;
const options = ${JSON.stringify(options)};
const count = (name) => { try { return readFileSync(file(name), 'utf8').split('\\n').filter(Boolean).length; } catch { return 0; } };
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const record = (method, params) => appendFileSync(file('calls.jsonl'), JSON.stringify({ method, params }) + '\\n');
const store = (id) => file('sessions/' + id + '.json');
mkdirSync(file('sessions'), { recursive: true });
appendFileSync(file('pids'), process.pid + '\\n');
let prompt;
let sequence = 0;
const waiting = new Map();
const consumed = { complete: count('complete'), request: count('request') };
const update = (value) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: prompt.sessionId, update: value } });
const reply = (result) => { if (!prompt) return; send({ jsonrpc: '2.0', id: prompt.id, result }); prompt = undefined; };
const fail = (error) => { if (!prompt) return; send({ jsonrpc: '2.0', id: prompt.id, error }); prompt = undefined; };
const request = (method, params) => new Promise((resolve) => {
 const id = 'agent-' + ++sequence;
 waiting.set(id, resolve);
 send({ jsonrpc: '2.0', id, method, params: { sessionId: prompt.sessionId, ...params } });
});
const custom = ${options.turn ? `async (text) => { ${options.turn} }` : "undefined"};
setInterval(async () => {
 if (!prompt || custom) return;
 if (count('request') > consumed.request) {
  consumed.request++;
  record('permission-answer', await request('session/request_permission', { options: [{ optionId: 'once', kind: 'allow_once' }] }));
 }
 if (count('complete') > consumed.complete) {
  consumed.complete++;
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } });
  reply({ stopReason: 'end_turn' });
 }
}, 10);
const handle = async (message) => {
 const params = message.params ?? {};
 record(message.method, params);
 switch (message.method) {
  case 'initialize':
   return { protocolVersion: 1, agentInfo: { name: options.name, version: '9.9.9' }, agentCapabilities: { loadSession: true }, authMethods: (options.authMethods ?? []).map((id) => ({ id, name: id })) };
  case 'session/new': {
   appendFileSync(file('setups'), 'setup\\n');
   while (existsSync(file('hold-setup'))) await Bun.sleep(10);
   const id = options.sessionIds?.[count('setups') - 1] ?? 'fictional-' + count('setups');
   writeFileSync(store(id), JSON.stringify({ prompts: [] }));
   return { sessionId: id };
  }
  case 'session/load': {
   if (!existsSync(store(params.sessionId))) throw { code: -32602, message: 'Session not found' };
   for (const text of JSON.parse(readFileSync(store(params.sessionId), 'utf8')).prompts)
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } } } });
   return {};
  }
  case 'session/prompt': {
   appendFileSync(file('sends'), 'send\\n');
   const text = params.prompt.map((part) => part.text).join('');
   const saved = JSON.parse(readFileSync(store(params.sessionId), 'utf8'));
   saved.prompts.push(text);
   writeFileSync(store(params.sessionId), JSON.stringify(saved));
   prompt = { id: message.id, sessionId: params.sessionId };
   if (custom) void custom(text);
   return;
  }
  default:
   return {};
 }
};
// The interval keeps this process alive; exit once the client's pipe closes.
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', (line) => {
 const message = JSON.parse(line);
 if (!message.method) {
  waiting.get(message.id)?.(message.result);
  waiting.delete(message.id);
  return;
 }
 if (message.method === 'session/cancel') {
  record(message.method, message.params);
  reply({ stopReason: 'cancelled' });
  return;
 }
 if (message.id === undefined) return;
 handle(message).then(
  (result) => { if (result !== undefined) send({ jsonrpc: '2.0', id: message.id, result }); },
  (error) => send({ jsonrpc: '2.0', id: message.id, error }),
 );
});
`,
	);
	chmodSync(executable, 0o700);
	const read = (name: string) => {
		try {
			return readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
		} catch {
			return [];
		}
	};
	return {
		executable,
		calls: () => read("calls.jsonl").map((line) => JSON.parse(line)),
		count: (name) => read(name).length,
		seed(sessionId) {
			mkdirSync(join(dir, "sessions"), { recursive: true });
			writeFileSync(
				join(dir, "sessions", `${sessionId}.json`),
				JSON.stringify({ prompts: [] }),
			);
		},
	};
}

/** Conformance fixture for a production adapter driving the fictional ACP agent. */
export function acpConformanceFixture(
	dir: string,
	agent: FictionalAcpAgent,
	adapter: AgentAdapter,
	model: string,
): AdapterFixture {
	const setupGate = join(dir, "hold-setup");
	return {
		adapter,
		cwd: dir,
		model,
		timeoutSetup: () => writeFileSync(setupGate, ""),
		releaseSetup: () => unlinkSync(setupGate),
		// ACP replies to a prompt at its terminal; the turn keeps running when that reply is not awaited.
		loseSendReply() {},
		complete: () => appendFileSync(join(dir, "complete"), "complete\n"),
		request(pending) {
			if (pending) appendFileSync(join(dir, "request"), "request\n");
		},
		sends: () => agent.count("sends"),
		setups: () => agent.count("setups"),
	};
}
