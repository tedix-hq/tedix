import { afterEach, expect, it } from "bun:test";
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
import { openCodePreflight } from "./lane-executor-preflight";
import { createOpenCodeLaneThread } from "./opencode-lane-thread";
import { openCodeLaneEnv } from "./opencode-lane-env";
import { runLaneProcess } from "./lane-run";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import {
	openCodeAdapter,
	openCodeExportStallState,
} from "./opencode-agent-adapter";
import {
	PROVIDER_AUTH_FAILURE_NOTE,
	PROVIDER_ROUTE_FAILURE_NOTE,
	resumeThenFresh,
} from "./lane-routing";
const dirs: string[] = [];
const originalPath = process.env.PATH;
const originalGatewayToken = process.env.CF_AI_GATEWAY_TOKEN;
afterEach(() => {
	process.env.PATH = originalPath;
	if (originalGatewayToken === undefined)
		delete process.env.CF_AI_GATEWAY_TOKEN;
	else process.env.CF_AI_GATEWAY_TOKEN = originalGatewayToken;
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const id = "ses_0123456789abABCDEFGHIJKLMN";
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "opencode-lane-test-"));
	dirs.push(dir);
	return dir;
}
/** A fictional `opencode` that serves its admitted session and runs `body` for a turn. */
function openCodeExecutable(dir: string, body: string) {
	const path = join(dir, "opencode");
	writeFileSync(
		path,
		`#!${process.execPath}
if (process.argv[2] === "serve") {
 const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch(request) {
  const url = new URL(request.url);
  if (url.pathname === '/api/info') return Response.json({version:'2.3.4'});
  if (url.pathname === '/api/session/${id}') return Response.json({data:{id:${JSON.stringify(id)},location:{directory:${JSON.stringify(dir)}}}});
  return new Response('',{status:404});
 }}); console.log('opencode server listening on '+server.url.origin);
} else {
${body}
}`,
	);
	chmodSync(path, 0o700);
	return path;
}
it("loads a gateway token only into the child and preserves an environment override", () => {
	const parent = { TEDIX_AGENT_SESSION: "codex:parent", PATH: "/bin" };
	const child = openCodeLaneEnv(parent, () => "fictional-keychain-token");
	expect(child.CF_AI_GATEWAY_TOKEN).toBe("fictional-keychain-token");
	expect(child.TEDIX_AGENT_SESSION).toBeUndefined();
	expect(parent).toEqual({ TEDIX_AGENT_SESSION: "codex:parent", PATH: "/bin" });
	expect(
		openCodeLaneEnv({ CF_AI_GATEWAY_TOKEN: "environment-token" }, () => {
			throw new Error("Keychain must not be read for an environment override");
		}).CF_AI_GATEWAY_TOKEN,
	).toBe("environment-token");
	expect(
		openCodeLaneEnv({}, () => undefined).CF_AI_GATEWAY_TOKEN,
	).toBeUndefined();
});
it("fails pre-flight only when the config names a gateway token that nothing supplies", () => {
	const dir = fixture();
	const env = { XDG_CONFIG_HOME: dir };
	const missing = () => ({});
	expect(openCodePreflight(env, missing)).toBeUndefined();
	mkdirSync(join(dir, "opencode"));
	writeFileSync(
		join(dir, "opencode", "opencode.jsonc"),
		'{"provider":{"azure":{"options":{"headers":{"cf-aig-authorization":"Bearer {env:CF_AI_GATEWAY_TOKEN}"}}}}}',
	);
	expect(openCodePreflight(env, missing)).toContain("CF_AI_GATEWAY_TOKEN");
	expect(
		openCodePreflight(env, missing, "google-vertex/gemini"),
	).toBeUndefined();
	expect(openCodePreflight(env, missing, "azure/model")).toContain(
		"CF_AI_GATEWAY_TOKEN",
	);
	expect(
		openCodePreflight(env, () => ({ CF_AI_GATEWAY_TOKEN: "fictional-token" })),
	).toBeUndefined();
});
it("recovers a stopped backend before resuming, falls back only on missing session, and never prompts during allocation", async () => {
	process.env.CF_AI_GATEWAY_TOKEN = "fictional-gateway-token";
	const dir = fixture();
	const executable = join(dir, "opencode");
	const requests = join(dir, "requests.jsonl");
	writeFileSync(
		executable,
		`#!${process.execPath}
import { appendFileSync } from 'node:fs';
if (process.env.CF_AI_GATEWAY_TOKEN !== 'fictional-gateway-token') process.exit(23);
if (process.argv[2] === 'run') {
 if (process.argv[process.argv.indexOf('--model')+1] !== 'fictional/model') process.exit(24);
 console.log(JSON.stringify({type:'step_finish',sessionID:${JSON.stringify(id)},part:{id:'step-1',tokens:{input:2,output:1}}}));
 process.exit(0);
}
const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch(request) {
 const url = new URL(request.url); appendFileSync(${JSON.stringify(requests)}, JSON.stringify({path:url.pathname,method:request.method})+'\\n');
 if (!request.headers.get('authorization')?.startsWith('Basic ')) return new Response('',{status:401});
 if (url.pathname === '/api/info') return Response.json({version:'2.3.4'});
 if (url.pathname === '/api/config') return Response.json([{type:'document',info:{model:{providerID:'other',model:'lower-priority'}}},{type:'directory'},{type:'document',info:{model:{providerID:'azure',model:'native/fictional-default'}}}]);
 if (url.pathname === '/api/session' || url.pathname === '/api/session/${id}') return Response.json({data:{id:${JSON.stringify(id)},location:{directory:${JSON.stringify(dir)}}}});
 return new Response('',{status:404});
}}); console.log('opencode server listening on '+server.url.origin);`,
	);
	chmodSync(executable, 0o700);
	const first = await createOpenCodeLaneThread(
		dir,
		"fictional/model",
		undefined,
		executable,
	);
	const recovered = await createOpenCodeLaneThread(
		dir,
		"fictional/model",
		first.thread.id,
		executable,
	);
	expect(recovered).toEqual(first);
	const fresh = await resumeThenFresh(
		() =>
			createOpenCodeLaneThread(
				dir,
				"fictional/model",
				"ses_aaaaaaaaaaaaABCDEFGHIJKLMN",
				executable,
			),
		() =>
			createOpenCodeLaneThread(dir, "fictional/model", undefined, executable),
	);
	expect(fresh.thread.id).toBe(id);
	await expect(
		createOpenCodeLaneThread(dir, "", undefined, executable),
	).rejects.toThrow("explicit provider/model");
	expect(readFileSync(requests, "utf8")).not.toContain("/api/config");
	expect(readFileSync(requests, "utf8")).not.toContain("/api/model/default");
	expect(readFileSync(requests, "utf8")).not.toContain("prompt");
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Inspect a fictional widget");
	process.env.PATH = `${dir}:${originalPath}`;
	const reports: Record<string, unknown>[] = [];
	expect(
		await runLaneProcess(
			[
				"run",
				"--executor",
				"opencode",
				"--model",
				"fictional/model",
				"--reasoning",
				"medium",
				"--project",
				"11111111-1111-4111-8111-111111111111",
				"--brief",
				brief,
				"--",
				executable,
			],
			{
				cwd: dir,
				report: async (input) => {
					reports.push(input);
					return {};
				},
			},
		),
	).toBe(0);
	expect(reports.at(-1)?.telemetry).toMatchObject({
		provider: "fictional",
		reasoningEffort: null,
		usageSamples: [{ model: "model", input: 2, output: 1 }],
	});
});
it("fails closed on backend startup failure", async () => {
	await expect(
		createOpenCodeLaneThread(
			fixture(),
			"fictional/model",
			undefined,
			"/missing/opencode",
			1000,
		),
	).rejects.toThrow();
});
it.each(["ok", "error", "foreign"])(
	"interprets OpenCode %s JSON events and verifies admitted identity",
	async (mode) => {
		const dir = fixture();
		const brief = join(dir, "brief.txt");
		writeFileSync(brief, "Inspect a fictional widget");
		const child = openCodeExecutable(
			dir,
			` process.stdin.resume();process.stdin.on('end',()=>{
 console.log(JSON.stringify({type:'text',sessionID:${JSON.stringify(mode === "foreign" ? "ses_aaaaaaaaaaaaABCDEFGHIJKLMN" : id)},part:{messageID:'one',text:'progress'}}));
 console.log(JSON.stringify({type:'text',sessionID:${JSON.stringify(id)},part:{messageID:'two',text:'final result'}}));
 for (let i=0;i<2;i++) console.log(JSON.stringify({type:'step_finish',sessionID:${JSON.stringify(id)},part:{id:'step-1',tokens:{input:100,output:130,reasoning:1012,cache:{read:40,write:10}}}}));
 ${mode === "error" ? "console.log(JSON.stringify({type:'error',error:{message:'429 rate limit'}}));" : ""}
 setTimeout(()=>process.exit(0),20);
 });`,
		);
		const reports: Record<string, unknown>[] = [];
		const code = await runLaneProcess(
			[
				"run",
				"--executor",
				"opencode",
				"--model",
				"fictional/model",
				"--project",
				"11111111-1111-4111-8111-111111111111",
				"--brief",
				brief,
				"--",
				child,
			],
			{
				cwd: dir,
				sessionKey: id,
				report: async (input) => {
					reports.push(input);
					return {};
				},
			},
		);
		expect(code).toBe(mode === "ok" ? 0 : 1);
		expect(reports.at(-1)?.sessionKey).toBe(id);
		const telemetry = reports.at(-1)?.telemetry as {
			finalMessage: string;
			outcome: string;
			usage: unknown;
			usageSamples: unknown;
		};
		expect(telemetry.outcome).toBe(mode === "ok" ? "succeeded" : "failed");
		expect(telemetry.usage).toEqual({
			input: 150,
			output: 1142,
			cached: 40,
			reasoning: 1012,
		});
		expect(telemetry.usageSamples).toEqual([
			{
				model: "model",
				input: 150,
				output: 1142,
				cached: 40,
				reasoning: 1012,
				cacheWrite: 10,
			},
		]);
		if (mode === "ok") expect(telemetry.finalMessage).toBe("final result");
		if (mode === "error") expect(telemetry.finalMessage).toContain("429");
	},
);

it("interrupts provider silence before tools and records a safe recovery reason", async () => {
	const dir = fixture();
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Inspect a fictional widget");
	const child = openCodeExecutable(
		dir,
		`process.stdin.resume(); process.stdin.on('end', () => {
	 console.log(JSON.stringify({type:'step_start',sessionID:${JSON.stringify(id)},part:{messageID:'stalled-message'}}));
 setInterval(() => {}, 1000);
});`,
	);
	const activities: Array<{ state: string }> = [];
	const reports: Record<string, unknown>[] = [];
	const code = await runLaneProcess(
		[
			"run",
			"--executor",
			"opencode",
			"--model",
			"fictional/model",
			"--project",
			"11111111-1111-4111-8111-111111111111",
			"--brief",
			brief,
			"--",
			child,
		],
		{
			cwd: dir,
			sessionKey: id,
			providerStallMs: 20,
			confirmProviderStallSafe: async () => true,
			onNativeActivity: (activity) => activities.push(activity),
			report: async (input) => {
				reports.push(input);
				return {};
			},
		},
	);
	expect(code).toBe(1);
	expect(activities.map((activity) => activity.state)).toEqual([
		"provider_waiting",
		"provider_stall_warning",
		"provider_stalled",
	]);
	expect(
		(reports.at(-1)?.telemetry as { finalMessage: string }).finalMessage,
	).toContain("safe fresh recovery");
});

it("distinguishes a read-only OpenCode turn from a settled tool and unknown state", () => {
	const messageId = "current";
	const state = (parts: unknown[], target = messageId) =>
		openCodeExportStallState(
			{
				info: { id },
				messages: [{ id: messageId, type: "assistant", content: parts }],
			},
			id,
			target,
		);
	expect(state([{ type: "reasoning" }])).toBe("clean");
	expect(state([{ type: "tool", state: { status: "completed" } }])).toBe(
		"settled",
	);
	expect(state([{ type: "tool", state: { status: "running" } }])).toBe(
		"unknown",
	);
	expect(state([], "older")).toBe("unknown");
});

it("stops a silent OpenCode turn after a resolved approval and completed tool", async () => {
	const dir = fixture();
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Inspect a fictional widget");
	const child = openCodeExecutable(
		dir,
		`const { spawn } = await import("node:child_process");
const sessionID = ${JSON.stringify(id)};
const messageID = "after-tool";
const tool = { type: "tool", id: "part", callID: "one", tool: "shell", state: { status: "completed" } };
if (process.argv.includes("export")) {
  console.log(JSON.stringify({ info: { id: sessionID }, messages: [{ id: "user", type: "user" }, { id: "previous", type: "assistant", content: [tool] }, { id: messageID, type: "assistant", content: [] }] }));
  process.exit(0);
}
const helper = spawn("/bin/sleep", ["10"], { stdio: "ignore" });
const leave = () => { helper.kill(); process.exit(1); };
process.on("SIGTERM", leave);
setTimeout(leave, 2500);
for (const event of [
  { type: "step_start", part: { messageID } },
  { type: "permission.asked", properties: { id: "approval", sessionID } },
  { type: "permission.replied", properties: { requestID: "approval", sessionID } },
  { type: "tool_use", part: tool },
]) console.log(JSON.stringify({ sessionID, ...event }));
`,
	);
	const activities: string[] = [];
	expect(
		await runLaneProcess(
			[
				"run",
				"--executor",
				"opencode",
				"--model",
				"fictional/model",
				"--project",
				"11111111-1111-4111-8111-111111111111",
				"--brief",
				brief,
				"--",
				child,
			],
			{
				cwd: dir,
				sessionKey: id,
				providerStallMs: 100,
				onNativeActivity: ({ state }) => activities.push(state),
				report: async () => ({}),
			},
		),
	).toBe(1);
	expect(
		activities.filter((state) => state.startsWith("provider_stall")),
	).toEqual(["provider_stall_warning", "provider_stall_stopped"]);
});

it("does not turn a completed provider turn into a stall after inspection finishes", async () => {
	const dir = fixture();
	const brief = join(dir, "brief.txt");
	const finish = join(dir, "finish");
	writeFileSync(brief, "Inspect a fictional widget");
	const child = openCodeExecutable(
		dir,
		`const { existsSync } = await import('node:fs');
process.stdin.resume(); process.stdin.on('end', () => {
 console.log(JSON.stringify({type:'step_start',sessionID:${JSON.stringify(id)},part:{messageID:'finished-message'}}));
 const deadline = Date.now() + 2000;
 const waiting = setInterval(() => {
   if (existsSync(${JSON.stringify(finish)}) || Date.now() >= deadline) clearInterval(waiting);
 }, 2);
});`,
	);
	const activities: Array<{ state: string }> = [];
	const inspection = Promise.withResolvers<boolean>();
	let inspected = false;
	const code = await runLaneProcess(
		[
			"run",
			"--executor",
			"opencode",
			"--model",
			"fictional/model",
			"--project",
			"11111111-1111-4111-8111-111111111111",
			"--brief",
			brief,
			"--",
			child,
		],
		{
			cwd: dir,
			sessionKey: id,
			providerStallMs: 10,
			confirmProviderStallSafe: () => {
				inspected = true;
				writeFileSync(finish, "");
				return inspection.promise;
			},
			onNativeActivity: (activity) => activities.push(activity),
			report: async () => ({}),
		},
	);
	inspection.resolve(true);
	await inspection.promise;
	expect(inspected).toBe(true);
	expect(code).toBe(0);
	expect(activities.map((activity) => activity.state)).toEqual([
		"provider_waiting",
		"provider_stall_warning",
	]);
});

it("never interrupts or double-counts a turn after a tool action starts", async () => {
	const dir = fixture();
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Inspect a fictional widget");
	const child = openCodeExecutable(
		dir,
		`process.stdin.resume(); process.stdin.on('end', () => {
 console.log(JSON.stringify({type:'step_start',sessionID:${JSON.stringify(id)}}));
 const tool = {type:'tool_use',sessionID:${JSON.stringify(id)},part:{callID:'call-1',tool:'shell',state:{status:'running'}}};
 console.log(JSON.stringify(tool)); console.log(JSON.stringify(tool));
 setTimeout(() => { console.log(JSON.stringify({type:'text',sessionID:${JSON.stringify(id)},part:{messageID:'done',text:'finished'}})); process.exit(0); }, 80);
});`,
	);
	const reports: Record<string, unknown>[] = [];
	const code = await runLaneProcess(
		[
			"run",
			"--executor",
			"opencode",
			"--model",
			"fictional/model",
			"--project",
			"11111111-1111-4111-8111-111111111111",
			"--brief",
			brief,
			"--",
			child,
		],
		{
			cwd: dir,
			sessionKey: id,
			providerStallMs: 20,
			report: async (input) => {
				reports.push(input);
				return {};
			},
		},
	);
	expect(code).toBe(0);
	expect(
		(reports.at(-1)?.telemetry as { tools: Record<string, number> }).tools,
	).toEqual({ shell: 1 });
});

it("ends and settles a finished turn that only waits on background tasks", async () => {
	const dir = fixture();
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Inspect a fictional widget");
	const child = openCodeExecutable(
		dir,
		`process.stdin.resume(); process.stdin.on('end', () => {
 console.log(JSON.stringify({type:'text',sessionID:${JSON.stringify(id)},part:{messageID:'final',text:'final result'}}));
 console.log(JSON.stringify({type:'step_finish',sessionID:${JSON.stringify(id)},part:{id:'step-1',reason:'stop',tokens:{input:100,output:10}}}));
 console.log(JSON.stringify({type:'background_wait',sessionID:${JSON.stringify(id)},jobs:[{id:'sh_1',kind:'shell',title:'sleep 3600'}]}));
 setInterval(() => {}, 1000);
});`,
	);
	const reports: Record<string, unknown>[] = [];
	const code = await runLaneProcess(
		[
			"run",
			"--executor",
			"opencode",
			"--model",
			"fictional/model",
			"--project",
			"11111111-1111-4111-8111-111111111111",
			"--brief",
			brief,
			"--",
			child,
		],
		{
			cwd: dir,
			sessionKey: id,
			backgroundWaitIdleMs: 40,
			report: async (input) => {
				reports.push(input);
				return {};
			},
		},
	);
	expect(code).toBe(0);
	const telemetry = reports.at(-1)?.telemetry as {
		finalMessage: string;
		outcome: string;
		usage: unknown;
	};
	expect(telemetry.outcome).toBe("succeeded");
	expect(telemetry.finalMessage).toBe("final result");
	expect(telemetry.usage).toEqual({
		input: 100,
		output: 10,
		cached: 0,
		reasoning: 0,
	});
});

it("keeps a run whose events continue after a background_wait", async () => {
	const dir = fixture();
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Inspect a fictional widget");
	const child = openCodeExecutable(
		dir,
		`process.stdin.resume(); process.stdin.on('end', () => {
 console.log(JSON.stringify({type:'text',sessionID:${JSON.stringify(id)},part:{messageID:'one',text:'first'}}));
 console.log(JSON.stringify({type:'step_finish',sessionID:${JSON.stringify(id)},part:{id:'step-1',reason:'stop',tokens:{input:1,output:1}}}));
 console.log(JSON.stringify({type:'background_wait',sessionID:${JSON.stringify(id)},jobs:[{id:'sh_1',kind:'shell',title:'sleep 1'}]}));
 setTimeout(() => {
  console.log(JSON.stringify({type:'step_start',sessionID:${JSON.stringify(id)},part:{messageID:'two'}}));
  console.log(JSON.stringify({type:'text',sessionID:${JSON.stringify(id)},part:{messageID:'two',text:'resumed'}}));
  console.log(JSON.stringify({type:'step_finish',sessionID:${JSON.stringify(id)},part:{id:'step-2',reason:'stop',tokens:{input:2,output:2}}}));
  process.exit(0);
 }, 60);
});`,
	);
	const reports: Record<string, unknown>[] = [];
	const code = await runLaneProcess(
		[
			"run",
			"--executor",
			"opencode",
			"--model",
			"fictional/model",
			"--project",
			"11111111-1111-4111-8111-111111111111",
			"--brief",
			brief,
			"--",
			child,
		],
		{
			cwd: dir,
			sessionKey: id,
			backgroundWaitIdleMs: 200,
			report: async (input) => {
				reports.push(input);
				return {};
			},
		},
	);
	expect(code).toBe(0);
	const telemetry = reports.at(-1)?.telemetry as {
		finalMessage: string;
		outcome: string;
	};
	expect(telemetry.outcome).toBe("succeeded");
	expect(telemetry.finalMessage).toBe("resumed");
});

it.each([
	[
		"ProviderAuthError",
		"401 Unauthorized from the AI Gateway",
		PROVIDER_AUTH_FAILURE_NOTE,
	],
	[
		"provider.no-route",
		"Variant unavailable for fictional/model: medium",
		PROVIDER_ROUTE_FAILURE_NOTE,
	],
])(
	"marks %s so the dispatcher pauses instead of failing the task",
	async (name, message, note) => {
		const dir = fixture();
		const brief = join(dir, "brief.txt");
		writeFileSync(brief, "Inspect a fictional widget");
		const child = openCodeExecutable(
			dir,
			`process.stdin.resume(); process.stdin.on('end', () => {
 console.log(JSON.stringify({type:'error',sessionID:${JSON.stringify(id)},error:${JSON.stringify({ name, data: { message } })}}));
 process.exit(1);
});`,
		);
		const reports: Record<string, unknown>[] = [];
		const code = await runLaneProcess(
			[
				"run",
				"--executor",
				"opencode",
				"--model",
				"fictional/model",
				"--project",
				"11111111-1111-4111-8111-111111111111",
				"--brief",
				brief,
				"--",
				child,
			],
			{
				cwd: dir,
				sessionKey: id,
				report: async (input) => {
					reports.push(input);
					return {};
				},
			},
		);
		expect(code).toBe(1);
		const telemetry = reports.at(-1)?.telemetry as {
			finalMessage: string;
			outcome: string;
		};
		expect(telemetry.outcome).toBe("failed");
		expect(telemetry.finalMessage).toContain(note);
		expect(telemetry.finalMessage).toContain(name);
	},
);

function conformanceFixture(): AdapterFixture {
	const dir = fixture();
	const file = (name: string) => join(dir, name);
	const count = (name: string) => {
		try {
			return readFileSync(file(name), "utf8").split("\n").filter(Boolean)
				.length;
		} catch {
			return 0;
		}
	};
	const executable = join(dir, "opencode");
	writeFileSync(
		executable,
		`#!${process.execPath}
import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
const file = (name) => ${JSON.stringify(dir)} + '/' + name;
const session = {data:{id:${JSON.stringify(id)},location:{directory:${JSON.stringify(dir)}}}};
if (process.argv[2] === '--version') console.log('2.3.4');
else if (process.argv[2] === 'serve') {
 const server = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request) {
  const url = new URL(request.url);
  if (url.pathname === '/api/info') return Response.json({version:'2.3.4'});
  if (url.pathname === '/api/session' && request.method === 'POST') {
   appendFileSync(file('setups'), 'setup\\n');
   if (existsSync(file('slow'))) { unlinkSync(file('slow')); await Bun.sleep(1500); }
   return Response.json(session);
  }
  if (url.pathname === '/api/session/${id}') return Response.json(session);
  return new Response('',{status:404});
 }}); console.log('opencode server listening on '+server.url.origin);
} else {
 appendFileSync(file('sends'), 'send\\n');
 console.log(JSON.stringify({type:'step_start',sessionID:${JSON.stringify(id)},part:{messageID:'answer'}}));
 const timer = setInterval(() => {
  if (!existsSync(file('complete'))) return;
  unlinkSync(file('complete')); clearInterval(timer);
  console.log(JSON.stringify({type:'text',sessionID:${JSON.stringify(id)},part:{messageID:'answer',text:'Answer'}}));
  console.log(JSON.stringify({type:'step_finish',sessionID:${JSON.stringify(id)},part:{id:'step',reason:'stop'}}));
 }, 10);
}`,
	);
	chmodSync(executable, 0o700);
	return {
		adapter: openCodeAdapter({
			executable,
			turnDirectory: () => join(dir, "turns"),
			setupTimeoutMs: 1000,
			pollMs: 20,
		}),
		cwd: dir,
		model: "fictional/model",
		timeoutSetup: () => writeFileSync(file("slow"), ""),
		// A turn is delivered once its process starts; there is no separate reply to lose.
		loseSendReply() {},
		complete: () => writeFileSync(file("complete"), ""),
		request() {},
		sends: () => count("sends"),
		setups: () => count("setups"),
	};
}

adapterConformance("opencode", conformanceFixture);
