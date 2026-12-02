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
import { claudeTranscript, createClaudeLaneThread } from "./claude-lane-thread";
import { prepareLaneAgent } from "./lane-agent";
import { runLaneProcess } from "./lane-run";
import type { AgentSessionSnapshot } from "./agent-adapter";

const directories: string[] = [];
const id = "11111111-1111-4111-8111-111111111111";
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function fixture(mode = "ok") {
	const dir = mkdtempSync(join(tmpdir(), "claude-lane-test-"));
	directories.push(dir);
	const executable = join(dir, "claude");
	writeFileSync(
		executable,
		`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const root=process.env.CLAUDE_CONFIG_DIR;
if (!process.argv.includes('--input-format')) {
 const args=process.argv.slice(2);
 const resume=args.includes('--resume');
 const sessionId=args[args.indexOf(resume?'--resume':'--session-id')+1];
 const dir=path.join(root,'projects','fictional-project');
 const transcript=path.join(dir,sessionId+'.jsonl');
 if (sessionId!==${JSON.stringify(id)} || fs.existsSync(transcript)!==resume) process.exit(2);
 fs.mkdirSync(dir,{recursive:true});
 let brief='';
 process.stdin.on('data',chunk=>{brief+=chunk;});
 process.stdin.on('end',()=>{
  const text='Responded to '+brief;
  const message={id:'message-'+brief,role:'assistant',content:[{type:'text',text}],usage:{input_tokens:3,output_tokens:1}};
  fs.appendFileSync(path.join(root,'turns.jsonl'),JSON.stringify({resume,session:process.env.TEDIX_AGENT_SESSION})+String.fromCharCode(10));
  fs.appendFileSync(transcript,JSON.stringify({type:'assistant',sessionId,message,timestamp:new Date().toISOString()})+String.fromCharCode(10));
  console.log(JSON.stringify({type:'system',subtype:'init',session_id:sessionId}));
  console.log(JSON.stringify({type:'assistant',message}));
  console.log(JSON.stringify({type:'result',subtype:'success',result:text}));
 });
} else {
fs.mkdirSync(path.join(root,'sessions'),{recursive:true});
const registry=path.join(root,'sessions',process.pid+'.json');
fs.writeFileSync(registry,JSON.stringify({pid:${mode === "wrong-pid" ? "process.pid+1" : "process.pid"},startedAt:${mode === "stale" ? "0" : "Date.now()"},cwd:process.cwd(),sessionId:${JSON.stringify(id)},version:'2.1.test'}));
const requests=[];
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line); requests.push(frame);
 fs.writeFileSync(path.join(root,'observed.json'),JSON.stringify({args:process.argv.slice(2),requests,parent:process.env.TEDIX_AGENT_SESSION,thread:process.env.CODEX_THREAD_ID,nested:process.env.CLAUDECODE,model:process.env.ANTHROPIC_MODEL}));
 if(${JSON.stringify(mode)}==='timeout')return;
 if(${JSON.stringify(mode)}==='failed')process.exit(1);
 const response=frame.request.subtype==='initialize'?{pid:process.pid,claude_code_version:'2.1.test'}:{model:${mode === "missing-model" ? "null" : "'native-fictional-model'"}};
 console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response}}));
});
}
`,
	);
	chmodSync(executable, 0o700);
	return {
		dir,
		executable,
		env: {
			...process.env,
			CLAUDE_CONFIG_DIR: dir,
			TEDIX_AGENT_SESSION: "parent",
			CODEX_THREAD_ID: "parent-thread",
			CLAUDECODE: "1",
			ANTHROPIC_MODEL: "fictional-model",
		},
	};
}
it("captures native identity before the PID record disappears with explicit effort and permission mode", async () => {
	const f = fixture();
	expect(
		await createClaudeLaneThread(f.dir, f.executable, f.env, 5000),
	).toEqual({
		thread: { id, cliVersion: "2.1.test" },
		model: "native-fictional-model",
		modelProvider: "anthropic",
	});
	expect(
		JSON.parse(readFileSync(join(f.dir, "observed.json"), "utf8")),
	).toEqual({
		args: [
			"--effort",
			"medium",
			"--permission-mode",
			"auto",
			"-p",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--verbose",
		],
		model: "fictional-model",
		requests: [
			{
				type: "control_request",
				request_id: "1",
				request: { subtype: "initialize" },
			},
			{
				type: "control_request",
				request_id: "2",
				request: { subtype: "get_context_usage", detail: "summary" },
			},
		],
	});
});
it("runs the metadata fixture without a runtime on PATH", async () => {
	const f = fixture();
	expect(
		await createClaudeLaneThread(
			f.dir,
			f.executable,
			{ ...f.env, PATH: "" },
			5000,
		),
	).toEqual({
		thread: { id, cliVersion: "2.1.test" },
		model: "native-fictional-model",
		modelProvider: "anthropic",
	});
});
// Each child lifecycle gets its own test budget instead of sharing one deadline.
it.each([
	[
		"wrong-pid",
		"Claude did not expose a verified native PID/session record; no model turn launched",
	],
	["failed", "Claude metadata process exited before admission"],
	[
		"timeout",
		"Claude metadata initialization timed out; no model turn launched",
	],
	[
		"missing-model",
		"Claude did not return its native model; no model turn launched",
	],
	[
		"stale",
		"Claude did not expose a verified native PID/session record; no model turn launched",
	],
])("does not admit %s metadata", async (mode, message) => {
	const f = fixture(mode);
	await expect(
		createClaudeLaneThread(
			f.dir,
			f.executable,
			f.env,
			mode === "timeout" ? 20 : 5000,
		),
	).rejects.toThrow(message);
});
it("locates only an unambiguous native transcript and rejects path-shaped identities", () => {
	const f = fixture();
	const project = join(f.dir, "projects", "fictional-project");
	mkdirSync(project, { recursive: true });
	const path = join(project, `${id}.jsonl`);
	writeFileSync(path, "not read by the locator");
	expect(claudeTranscript(id, f.dir)).toBe(path);
	expect(claudeTranscript("../other", f.dir)).toBeUndefined();
	const duplicate = join(f.dir, "projects", "another-project");
	mkdirSync(duplicate);
	writeFileSync(join(duplicate, `${id}.jsonl`), "ambiguous");
	expect(claudeTranscript(id, f.dir)).toBeUndefined();
});

it("launches Claude Code in its prepared session and observes a recovered turn without resending", async () => {
	const f = fixture();
	const prepare = (resume?: string) =>
		prepareLaneAgent(
			"claude-code",
			f.dir,
			f.executable,
			undefined,
			resume,
			f.env,
		);
	const prepared = await prepare();
	const brief = join(f.dir, "brief.txt");
	const transcript = join(
		f.dir,
		"projects",
		"fictional-project",
		`${id}.jsonl`,
	);
	let pending: AgentSessionSnapshot["pending"];
	const run = (agent: typeof prepared.agent, recover?: typeof pending) =>
		runLaneProcess(
			[
				"run",
				"--executor",
				"claude-code",
				"--project",
				id,
				"--brief",
				brief,
				"--transcript",
				transcript,
			],
			{
				cwd: f.dir,
				sessionKey: prepared.thread.id,
				agentIdentity: {
					session: `claude-code:${id}`,
					principal: "attempt-executor",
				},
				admitted: true,
				detachedOutputDirectory: f.dir,
				nativeAgent: {
					agent,
					pending: recover,
					checkpoint: (snapshot) => {
						pending = snapshot.pending;
					},
					onTurnStarted() {},
				},
				report: async () => ({}),
			},
		);
	try {
		writeFileSync(brief, "first");
		expect(await run(prepared.agent)).toBe(0);
		writeFileSync(brief, "follow-up");
		expect(await run(prepared.agent)).toBe(0);
		expect(pending?.turnId).toBeDefined();
	} finally {
		await prepared.agent.close();
	}
	const resumed = await prepare(id);
	try {
		expect(await run(resumed.agent, pending)).toBe(0);
	} finally {
		await resumed.agent.close();
	}
	const turns = readFileSync(join(f.dir, "turns.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(turns).toEqual([
		{ resume: false, session: `claude-code:${id}` },
		{ resume: true, session: `claude-code:${id}` },
	]);
});
