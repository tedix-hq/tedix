import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cliRead } from "./hooks/cli-json-read";
import { recallForSituation } from "./hooks/situational-recall";
import { renderRecall } from "@tedix/context-core/situational-recall";
import { sessionRunUsage } from "./session-run-usage";
import { selfCommand } from "./shared";

export const runnerUsage = `Start a runner to pick up assigned Work on this machine.

tedix runner serve --executor codex|claude-code|cursor|antigravity|opencode|devin|t3|tedi|local-<name>|any-local [--placement-config <file>] [--tedi <slug>] [--project UUID] [--coordinated] [--accept-proposed] [--rules <OS skill UUID|slug>] [--repo path] [--idle-takeover-minutes N] [--checkout-cap-gb N] [--install] [--once]
  --machine-tools-only   answer a tedi's machine tool calls and run no Work; the host agent starts one per machine
tedix runner remote-job send|receive|inspect --input <file> --workspace <profile> --organization <org>

The previous commands tedix lane serve and tedix lane remote-job still work.`;

export const schedulerUsage = `Show how the Scheduler selects an agent for Work.

tedix scheduler placement [--placement-config <file>] [--json]

The previous command tedix lane routing and flag --routing-config still work.`;

export const sessionUsage = `${sessionRunUsage}

tedix session start "<title>" --project <id> [--work-item <id>]
tedix session brief <brief-file> [--host codex|claude]  # enriched brief for launchers
tedix session heartbeat
tedix session done|fail "<note>" [--commit <sha> ...]

Register from inside the agent session after tedix agent start.
Uses normal Work admission and a session-scoped pointer; never inherits a launcher's
Attempt. --work-item attaches an existing accepted item. Report liveness while working.
The capture-stop hook also reports it. Tedix detects stale and expired Attempts
on its server tick, independently of this local session.
Workspace and organization must stay the same on start and settlement.
The previous tedix lane commands and --lane-transcript flag still work.`;

export const laneUsage = `Previous commands still work. Use runner serve for lane serve, scheduler placement
for lane routing and session run for lane run.

${runnerUsage}

${schedulerUsage}

${sessionUsage}`;

export async function prefixLaneBrief(
	brief: string,
	scope: string[],
	harness: string,
	expectedOrganizationId?: string,
	cwd = process.cwd(),
): Promise<{ brief: string; recall: string; recallStatus: string }> {
	try {
		const lessons = await recallForSituation(
			{
				env: process.env,
				stdin: "{}",
				cwd,
				read: cliRead,
				write: () => {},
			},
			{ text: brief },
			{ scope, harness, expectedOrganizationId },
		);
		const recall = renderRecall(lessons);
		return {
			brief: recall ? `${recall}\n\n${brief}` : brief,
			recall,
			recallStatus: recall ? "matched" : "none",
		};
	} catch {
		return { brief, recall: "", recallStatus: "unavailable" };
	}
}

export function sessionKeyForHost(env: NodeJS.ProcessEnv): string {
	if (env.TEDIX_AGENT_SESSION) return env.TEDIX_AGENT_SESSION;
	// A Codex child can inherit the launcher's Claude id.
	if (env.DEVIN_SESSION_ID) return `devin:${env.DEVIN_SESSION_ID}`;
	if (env.CODEX_THREAD_ID) return `codex:${env.CODEX_THREAD_ID}`;
	if (env.CLAUDE_CODE_SESSION_ID)
		return `claude-code:${env.CLAUDE_CODE_SESSION_ID}`;
	throw new Error(
		"An agent needs its own host session id; set TEDIX_AGENT_SESSION",
	);
}

export type Lane = {
	id: string;
	scope: string[];
	session: string;
	phase?: "created" | "accepted" | "running" | "settled";
	result?: Record<string, unknown>;
	projectId?: string;
	attemptId?: string;
	repo?: string;
};

function laneDirectory(env: NodeJS.ProcessEnv) {
	return join(env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"), "lanes");
}

export function lanePath(
	session: string,
	scope: string[],
	env: NodeJS.ProcessEnv,
) {
	const dir = laneDirectory(env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return join(
		dir,
		`${createHash("sha256")
			.update(JSON.stringify([session, scope]))
			.digest("hex")}.json`,
	);
}

export function command(args: string[], env: NodeJS.ProcessEnv) {
	const [executable, prefix] = selfCommand();
	return spawnSync(executable, [...prefix, ...args], {
		env,
		encoding: "utf8",
		timeout: 60_000,
		maxBuffer: 4_194_304,
	});
}

export function work(args: string[], lane: Pick<Lane, "scope" | "session">) {
	const result = command([...lane.scope, "work", ...args, "--json"], {
		...process.env,
		TEDIX_AGENT_SESSION: lane.session,
	});
	if (result.status !== 0)
		throw new Error(result.stderr || result.stdout || "Work command failed");
	return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** Heartbeat this host's registered lanes without holding up the Stop hook. */
export function heartbeatLaneSession(
	session: string,
	env: NodeJS.ProcessEnv,
): void {
	const dir = laneDirectory(env);
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return;
	}
	const [executable, prefix] = selfCommand();
	for (const file of files) {
		if (!file.endsWith(".json")) continue;
		try {
			const lane = JSON.parse(readFileSync(join(dir, file), "utf8")) as Lane;
			if (lane.session !== session || !lane.id) continue;
			const child = spawn(
				executable,
				[...prefix, ...lane.scope, "work", "heartbeat", lane.id, "--json"],
				{
					env: { ...process.env, TEDIX_AGENT_SESSION: lane.session },
					detached: process.platform !== "win32",
					stdio: "ignore",
				},
			);
			child.on("error", () => {});
			child.unref();
		} catch {
			/* An unreadable lane must not stop the hook or the other lanes. */
		}
	}
}
