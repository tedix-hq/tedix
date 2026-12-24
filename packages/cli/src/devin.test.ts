import { afterEach, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { devinCliCommand, devinPermissionProfile } from "./devin-config";
import { withTaskBudget } from "./lane-limits";
import { runSessionProcess } from "./session-run";
import { devinContextOutput } from "./hooks/devin-event";
import { devinPermissionBlock } from "./hooks/devin-permission";
import { devinDeclaredSuccess } from "./lane-run-devin";
import type { SessionRunDeps } from "./session-run-options";

test("Devin passes through hook output that is not a JSON object", () => {
	for (const line of ["null", "plain text", " [ 1 ] "]) {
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
const originalXdgConfig = process.env.XDG_CONFIG_HOME;
afterEach(() => {
	if (originalXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = originalXdgConfig;
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function temporary() {
	const dir = mkdtempSync(join(tmpdir(), "tedix-devin-test-"));
	directories.push(dir);
	return dir;
}
const sessionId = "quiet-river";

function fakeDevin(dir: string, resumedSession: string) {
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
const command = process.argv[2];
const sessionId = ${JSON.stringify(sessionId)};
if (command === 'auth') { console.log('Not logged in'); process.exit(1); }
if (command === '--version') { console.log('devin 3000.11.92 (7f4e64980e22)'); process.exit(0); }
if (command === 'list') {
  console.log(JSON.stringify(fs.existsSync('persisted') ? [{ id: sessionId }] : []));
  process.exit(0);
}
if (command !== 'acp') process.exit(42);
const replies = {
  initialize: {
    protocolVersion: 1,
    agentInfo: { name: 'devin', version: '0.0.0-dev' },
    agentCapabilities: { loadSession: true },
  },
  'session/load': {
    sessionId: ${JSON.stringify(resumedSession)},
    configOptions: [{ category: 'model', currentValue: 'model-2026-10-01' }],
  },
  'session/set_mode': {},
  'session/prompt': {
    stopReason: 'end_turn',
    usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 20 },
  },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (!Object.hasOwn(replies, method)) process.exit(42);
  if (method === 'session/prompt') fs.writeFileSync('persisted', sessionId);
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: replies[method] }));
});
`,
	);
	chmodSync(path, 0o700);
	return path;
}

async function runDevin(
	options: Pick<SessionRunDeps, "limits" | "limitState"> = {},
	resumedSession = sessionId,
) {
	const dir = temporary();
	const binary = fakeDevin(dir, resumedSession);
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Read-only smoke");
	let lastReport: Record<string, unknown> | undefined;
	const exitCode = await runSessionProcess(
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
			...options,
			cwd: dir,
			sessionKey: sessionId,
			report: async (value) => {
				lastReport = value;
				return {};
			},
		},
	);
	return { exitCode, lastReport };
}

function permissionBlock(root: string, tool_name: string, tool_input: object) {
	return devinPermissionBlock(JSON.stringify({ tool_name, tool_input }), root);
}

test("the permission fence rejects exec environment overrides", () => {
	const root = temporary();
	expect(
		permissionBlock(root, "exec", {
			command: "git commit --amend",
			env: { GIT_EDITOR: "printf hidden >" },
		}),
	).toContain("environment overrides");
});

test("lane tools cannot read or write the shared Devin plugin OAuth store", async () => {
	const root = temporary();
	const path = join(homedir(), ".local/share/devin/mcp/oauth/example.json");
	const permissions = (await devinPermissionProfile(root)).permissions;
	for (const tool of ["read", "write"]) {
		expect(permissionBlock(root, tool, { path })).toContain("protected");
	}
	for (const operation of ["Read", "Write"]) {
		expect(permissions.deny).toContain(
			`${operation}(~/.local/share/devin/mcp/oauth/**)`,
		);
		expect(permissions.deny).toContain(
			`${operation}(${homedir()}/.local/share/devin/mcp/oauth/**)`,
		);
	}
	expect(permissionBlock(root, "exec", { command: `cat ${path}` })).toContain(
		"protected",
	);
});

test("permission fence blocks traversal, symlinks, secrets and prohibited commands", async () => {
	const dir = temporary();
	const root = join(dir, "repo");
	mkdirSync(root);
	symlinkSync(dir, join(root, "escape"));
	const write = (path: string) => permissionBlock(root, "write", { path });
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
		expect(permissionBlock(root, "exec", { command })).toContain("forbidden");
	const profile = await devinPermissionProfile(root, {
		id: sessionId,
		principalKey: "local-example",
	});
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
});

test("an ACP response from a different native session fails settlement", async () => {
	const { exitCode, lastReport } = await runDevin({}, "other-session");
	expect(exitCode).toBe(1);
	expect(lastReport).toMatchObject({
		state: "error",
		telemetry: {
			finalMessage: expect.stringContaining("ACP resumed a different session"),
		},
	});
});

test.each([
	{
		budget: { maxTokens: 180, maxCostUsd: 1 },
		reason:
			"Task contract token limit reached (180 tokens, not counting cache reads)",
	},
	{
		budget: { maxTokens: 1000, maxCostUsd: 0.02 },
		reason: "Attempt estimated cost limit reached ($0.02)",
	},
])(
	"Devin ends the Attempt at the reported budget ($reason)",
	async ({ budget, reason }) => {
		const { exitCode, lastReport } = await runDevin({
			limits: withTaskBudget({ usdPerMillionTokens: 100 }, budget),
			limitState: { startedAt: Date.now(), turns: 1, tokens: 50 },
		});
		expect(exitCode).toBe(1);
		expect(lastReport).toMatchObject({
			state: "error",
			telemetry: {
				finalMessage: reason,
				usage: { input: 120, output: 30, cached: 20 },
			},
		});
	},
);
