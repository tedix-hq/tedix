import { afterEach, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { devinCliCommand, devinPermissionProfile } from "./devin-config";
import { withTaskBudget, type LaneLimitState } from "./lane-limits";
import { runSessionProcess } from "./session-run";
import { devinContextOutput } from "./hooks/devin-event";
import { devinPermissionBlock } from "./hooks/devin-permission";
import { devinDeclaredSuccess } from "./lane-run-devin";

test("Devin passes through hook output that is not a JSON object", () => {
	for (const line of ["null", "plain text", " [ 1 ] ", ' "text" ', " 42 "]) {
		expect(devinContextOutput(line, "s")).toBe(line);
	}
});

test("Devin success requires a Work result envelope", () => {
	expect(
		devinDeclaredSuccess('TEDIX_LANE_RESULT {"outcome":"succeeded"}'),
	).toBe(false);
	expect(
		devinDeclaredSuccess('TEDIX_WORK_RESULT {"outcome":"succeeded"}'),
	).toBe(true);
});

const directories: string[] = [];
const originalPath = process.env.PATH;
const originalConfigDir = process.env.TEDIX_CONFIG_DIR;
const originalXdgConfig = process.env.XDG_CONFIG_HOME;
afterEach(() => {
	if (originalXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = originalXdgConfig;
	process.env.PATH = originalPath;
	if (originalConfigDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
	else process.env.TEDIX_CONFIG_DIR = originalConfigDir;
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function temporary() {
	const dir = mkdtempSync(join(tmpdir(), "tedix-devin-test-"));
	directories.push(dir);
	return dir;
}
function fakeDevin(dir: string) {
	process.env.XDG_CONFIG_HOME = join(dir, "user-config");
	mkdirSync(join(process.env.XDG_CONFIG_HOME, "devin"), { recursive: true });
	writeFileSync(
		join(process.env.XDG_CONFIG_HOME, "devin/config.json"),
		JSON.stringify({
			devin: { org_id: "org_fixture" },
			permissions: { allow: ["Exec(**)"] },
		}),
	);
	const path = join(dir, "devin");
	writeFileSync(
		path,
		`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log('Not logged in'); process.exit(1); }
if (args[0] === '--version') { console.log('devin 3000.11.92 (7f4e64980e22)'); process.exit(0); }
if (args[0] === 'list') { console.log(JSON.stringify(fs.existsSync('persisted') ? [{id:'quiet-river'}] : [])); process.exit(0); }
if (args[0] !== 'acp') process.exit(42);
const configPath = process.env.XDG_CONFIG_HOME+'/devin/config.json';
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const mcp = JSON.parse(fs.readFileSync(process.env.XDG_CONFIG_HOME+'/devin/mcp_config.json', 'utf8'));
fs.writeFileSync('acp-invocation.json',JSON.stringify({configPath,config,mcp}));
let mode = 'ask';
const metadata = m => {
  if (!['initialize','session/new','session/load'].includes(m.method)) process.exit(42);
  if (m.method === 'session/new' && m.params._meta?.['cognition.ai/persistOnCreate'] === true) fs.writeFileSync('persisted','quiet-river');
  const result = m.method === 'initialize' ? {protocolVersion:1,agentInfo:{name:'devin',version:'0.0.0-dev'},agentCapabilities:{loadSession:true,_meta:{'cognition.ai/persistOnCreate':true}}} : {sessionId:'quiet-river',configOptions:[{category:'model',currentValue:'model-2026-10-01'}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
};
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'session/set_mode') { mode = m.params.modeId; globalThis.console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{}})); return; }
 if (m.method !== 'session/prompt') { metadata(m); return; }
 if (config.devin?.org_id !== 'org_fixture') process.exit(2);
 fs.writeFileSync('persisted','quiet-river');
 let replySession = 'quiet-river';
 const prompt = m.params.prompt.map(p => p.text ?? '').join('').replace(/\\n<!-- tedix-turn:[^>]+ -->$/, '');
 const console = {
  log: text => process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:replySession,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:String(text)}}}})+'\\n'),
  error: text => process.stderr.write(String(text)+'\\n'),
 };
 fs.writeFileSync('mcp-invocation.json',JSON.stringify(mcp));
 fs.writeFileSync('invocation.json',JSON.stringify({args,prompt,cwd:process.cwd(),mode,config,configPath,sandbox:process.env.DEVIN_SANDBOX,pid:process.pid,inherited:process.env.CLAUDE_CODE_SESSION_ID,root:process.env.TEDIX_DEVIN_LANE_ROOT,session:process.env.TEDIX_AGENT_SESSION,workspace:process.env.TEDIX_WORKSPACE,organization:process.env.TEDIX_ORGANIZATION,tmpdir:process.env.TMPDIR,bunCache:process.env.BUN_INSTALL_CACHE_DIR}));
 console.log('Fake Devin completed the brief.');
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn',usage:{inputTokens:120,outputTokens:30,cachedInputTokens:20}}})+'\\n');
});
`,
	);
	chmodSync(path, 0o700);
	return path;
}

test("exec environment cannot hide editor scripts or disable guarded push fences", () => {
	const root = temporary();
	for (const env of [
		{ GIT_EDITOR: "printf hidden >" },
		{
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.hooksPath",
			GIT_CONFIG_VALUE_0: "/dev/null",
		},
		{ TEDIX_DEVIN_HEADLESS: "0" },
	]) {
		expect(
			devinPermissionBlock(
				JSON.stringify({
					tool_name: "exec",
					tool_input: { command: "git commit --amend", env },
				}),
				root,
			),
		).toBeDefined();
	}
});

test("lane tools cannot read or write the shared Devin plugin OAuth store", async () => {
	const root = temporary();
	const path = join(homedir(), ".local/share/devin/mcp/oauth/example.json");
	const permissions = (await devinPermissionProfile(root)).permissions;
	for (const tool_name of ["read", "write", "edit"]) {
		expect(
			devinPermissionBlock(
				JSON.stringify({ tool_name, tool_input: { path } }),
				root,
			),
		).toBeDefined();
	}
	for (const operation of ["Read", "Write"]) {
		expect(permissions.deny).toContain(
			`${operation}(~/.local/share/devin/mcp/oauth/**)`,
		);
		expect(permissions.deny).toContain(
			`${operation}(${homedir()}/.local/share/devin/mcp/oauth/**)`,
		);
	}
	expect(
		devinPermissionBlock(
			JSON.stringify({
				tool_name: "exec",
				tool_input: { command: `cat ${path}` },
			}),
			root,
		),
	).toBeDefined();
});

test("permission fence blocks traversal, symlinks, secrets and prohibited commands", async () => {
	const dir = temporary();
	const root = join(dir, "repo");
	mkdirSync(root);
	symlinkSync(dir, join(root, "escape"));
	const write = (path: string) =>
		devinPermissionBlock(
			JSON.stringify({ tool_name: "write", tool_input: { path } }),
			root,
		);
	expect(write("src/new.ts")).toBeUndefined();
	expect(write("../outside.ts")).toContain("inside");
	expect(write("escape/outside.ts")).toContain("inside");
	expect(write(".devin/config.local.json")).toContain("protected");
	for (const command of [
		"git push --force",
		"git -C . push origin main -f",
		"tedix --workspace test login",
		"bunx wrangler deploy",
	])
		expect(
			devinPermissionBlock(
				JSON.stringify({ tool_name: "exec", tool_input: { command } }),
				root,
			),
		).toBeDefined();
	const profile = await devinPermissionProfile(root, {
		id: "quiet-river",
		principalKey: "local-example",
	});
	expect(profile.permissions.allow).toContain(`Write(${root}/**)`);
	expect(profile.permissions.allow).toContain(`Exec(git -C ${root} fetch)`);
	expect(profile.permissions.allow).not.toContain("Exec(git -C)");
	for (const cli of ["tedix", devinCliCommand()]) {
		expect(profile.permissions.allow).toContain(
			`Exec(TEDIX_AGENT_SESSION=devin:quiet-river ${cli})`,
		);
		expect(profile.permissions.allow).toContain(
			`Exec(TEDIX_AGENT_SESSION=devin:quiet-river TEDIX_EXTERNAL_AGENT=local-example ${cli})`,
		);
		expect(profile.permissions.allow).not.toContain(
			`Exec(TEDIX_AGENT_SESSION=devin:other-session ${cli})`,
		);
	}
	expect(profile.permissions.deny).toContain("Exec(git push)");
	expect(profile.permissions.deny).toContain("Write(~/.ssh/**)");
});

test("an ACP response from a different native session fails settlement", async () => {
	const dir = temporary();
	const binary = fakeDevin(dir);
	writeFileSync(
		binary,
		readFileSync(binary, "utf8").replace(
			"sessionId:'quiet-river'",
			"sessionId:'other-session'",
		),
	);
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Read-only smoke");
	const reports: Record<string, unknown>[] = [];
	const result = await runSessionProcess(
		[
			"run",
			"--executor",
			"devin",
			"--project",
			"11111111-1111-4111-8111-111111111111",
			"--brief",
			brief,
			"--",
			binary,
		],
		{
			cwd: dir,
			sessionKey: "quiet-river",
			report: async (value) => {
				reports.push(value);
				return {};
			},
		},
	);
	expect(result).toBe(1);
	expect(reports.at(-1)?.state).toBe("error");
});

test.each([
	{
		budget: { maxTokens: 200, maxCostUsd: 1 },
		reason: "Attempt token limit reached (200 tokens)",
	},
	{
		budget: { maxTokens: 1000, maxCostUsd: 0.02 },
		reason: "Attempt estimated cost limit reached ($0.02)",
	},
])(
	"Devin ends the Attempt at the reported budget ($reason)",
	async ({ budget, reason }) => {
		const dir = temporary();
		const binary = fakeDevin(dir);
		const brief = join(dir, "brief.txt");
		writeFileSync(brief, "Read-only smoke");
		const limitState: LaneLimitState = {
			startedAt: Date.now(),
			turns: 1,
			tokens: 50,
		};
		const reports: Record<string, unknown>[] = [];
		const result = await runSessionProcess(
			[
				"run",
				"--executor",
				"devin",
				"--project",
				"11111111-1111-4111-8111-111111111111",
				"--brief",
				brief,
				"--",
				binary,
			],
			{
				cwd: dir,
				sessionKey: "quiet-river",
				limits: withTaskBudget({ usdPerMillionTokens: 100 }, budget),
				limitState,
				report: async (value) => {
					reports.push(value);
					return {};
				},
			},
		);
		expect(result).toBe(1);
		expect(limitState).toMatchObject({ turns: 2, tokens: 200, reason });
		expect(reports.at(-1)).toMatchObject({
			state: "error",
			telemetry: {
				finalMessage: reason,
				usage: { input: 120, output: 30, cached: 20 },
			},
		});
	},
);
