import { executorForHost } from "./agent-traits";
import { runSessionProcess } from "./session-run";
import { sessionRunUsage } from "./session-run-usage";
import { createHash } from "node:crypto";
import { briefRepository } from "@tedix/context-core/situational-recall";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { repoSlug } from "./hooks/prompt-context-boundary";
import { spawn, spawnSync } from "node:child_process";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cliTargetError, resolveCliSelectors } from "./organization-target";
import { selfCommand } from "./shared";
import { cliRead } from "./hooks/cli-json-read";
import { recallForSituation } from "./hooks/situational-recall";

export async function prefixLaneBrief(
	brief: string,
	scope: string[],
	harness: string,
	expectedOrganizationId?: string,
	cwd = process.cwd(),
): Promise<{ brief: string; recall: string; recallStatus: string }> {
	try {
		const recall = await recallForSituation(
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
		return {
			brief: recall ? `${recall}\n\n${brief}` : brief,
			recall,
			recallStatus: recall ? "matched" : "none",
		};
	} catch {
		return { brief, recall: "", recallStatus: "unavailable" };
	}
}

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

type Lane = {
	id: string;
	scope: string[];
	session: string;
	phase?: "created" | "accepted" | "running" | "settled";
	result?: Record<string, unknown>;
	projectId?: string;
	attemptId?: string;
	repo?: string;
};
function lanePath(session: string, scope: string[], env: NodeJS.ProcessEnv) {
	const dir = join(env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"), "lanes");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return join(
		dir,
		`${createHash("sha256")
			.update(JSON.stringify([session, scope]))
			.digest("hex")}.json`,
	);
}
function command(args: string[], env: NodeJS.ProcessEnv) {
	const [executable, prefix] = selfCommand();
	return spawnSync(executable, [...prefix, ...args], {
		env,
		encoding: "utf8",
		timeout: 60_000,
		maxBuffer: 4_194_304,
	});
}
function work(args: string[], lane: Pick<Lane, "scope" | "session">) {
	const result = command([...lane.scope, "work", ...args, "--json"], {
		...process.env,
		TEDIX_AGENT_SESSION: lane.session,
	});
	if (result.status !== 0)
		throw new Error(result.stderr || result.stdout || "Work command failed");
	return JSON.parse(result.stdout) as Record<string, unknown>;
}

export async function runWorkCommandGroup(
	args: string[],
	options: {
		json?: boolean;
		group?: "lane" | "runner" | "session" | "scheduler";
	} = {},
): Promise<number> {
	let verbIndex = 0;
	while (
		["-w", "--workspace", "--organization"].includes(args[verbIndex] ?? "")
	)
		verbIndex += 2;
	const group = options.group ?? "lane";
	const action = args[verbIndex];
	const separator = args.indexOf("--");
	const flags = separator < 0 ? args : args.slice(0, separator);
	const usage = {
		lane: laneUsage,
		runner: runnerUsage,
		scheduler: schedulerUsage,
		session: sessionUsage,
	}[group];
	if (!action || flags.includes("--help") || flags.includes("-h")) {
		console.log(usage);
		return 0;
	}
	// The old lane group combined these commands. Keep its original spellings
	// without letting a mistyped read command start a runner or a session.
	const owner =
		action === "serve" || action === "remote-job"
			? "runner"
			: action === "routing" || action === "placement"
				? "scheduler"
				: "session";
	if (group !== "lane" && group !== owner) throw new Error(usage);
	if (action === "remote-job") {
		const { runRemoteJobCommand } = await import("./remote-job-native");
		return runRemoteJobCommand([
			...args.slice(0, verbIndex),
			...args.slice(verbIndex + 1),
		]);
	}
	if (action === "routing" || action === "placement") {
		const { showSchedulerPlacement } =
			await import("./scheduler-placement-command");
		const { parseOptions } = await import("./options");
		const { options: scope } = parseOptions([
			...args.slice(0, verbIndex),
			"code",
		]);
		return showSchedulerPlacement(args.slice(verbIndex + 1), {
			...options,
			workspace: scope.workspace,
			organization: scope.organization,
		});
	}
	if (action === "tedi-turn") {
		const { runTediLaneTurn } = await import("./tedi-lane-turn");
		return runTediLaneTurn(args.slice(0, verbIndex), args.slice(verbIndex + 1));
	}
	if (action === "serve") {
		const { serveWork } = await import("./runner-serve");
		return serveWork([
			...args.slice(0, verbIndex),
			...args.slice(verbIndex + 1),
		]);
	}
	if (["run", "import", "report"].includes(action))
		return runSessionProcess([
			action,
			...args.slice(0, verbIndex),
			...args.slice(verbIndex + 1),
		]);
	const positional: string[] = [],
		scope: string[] = [],
		commits: string[] = [];
	let project: string | undefined,
		existing: string | undefined,
		briefFile: string | undefined,
		host: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (
			[
				"-w",
				"--workspace",
				"--organization",
				"--project",
				"--work-item",
				"--commit",
				"--brief-file",
				"--host",
			].includes(arg)
		) {
			const value = args[++i];
			if (!value || value.startsWith("--"))
				throw new Error(`${arg} needs a value`);
			if (arg === "--project") project = value;
			else if (arg === "--work-item") existing = value;
			else if (arg === "--commit") commits.push(value);
			else if (arg === "--brief-file") briefFile = value;
			else if (arg === "--host") host = value;
			else scope.push(arg === "-w" ? "--workspace" : arg, value);
		} else if (arg.startsWith("--"))
			throw new Error(`Unknown lane option ${arg}`);
		else positional.push(arg);
	}
	const session = sessionKeyForHost(process.env);
	// Include environment selectors in the pointer fence, including calls from hooks.
	const selectors = new Map<string, string>();
	for (let i = 0; i < scope.length; i += 2)
		selectors.set(scope[i]!, scope[i + 1]!);
	const { workspace, organization } = resolveCliSelectors(
		{
			workspace: selectors.get("--workspace"),
			organization: selectors.get("--organization"),
		},
		{ fallbackWorkspace: "" },
	);
	if (!workspace) throw cliTargetError("No workspace is selected.");
	selectors.set("--workspace", workspace);
	if (organization) selectors.set("--organization", organization);
	scope.splice(
		0,
		scope.length,
		...[...selectors].sort(([a], [b]) => a.localeCompare(b)).flat(),
	);
	if (positional[0] === "brief") {
		const file = positional[1];
		if (!file || positional.length !== 2)
			throw new Error("session brief requires one brief file");
		const brief = readFileSync(file, "utf8");
		if (brief.length > 1_048_576) throw new Error("Session brief exceeds 1 MB");
		const result = await prefixLaneBrief(brief, scope, executorForHost(host));
		console.log(options.json ? JSON.stringify(result.brief) : result.brief);
		return 0;
	}
	const path = lanePath(session, scope, process.env);
	let lane: Lane | undefined;
	try {
		lane = JSON.parse(readFileSync(path, "utf8")) as Lane;
	} catch {}
	const [verb, ...words] = positional;
	const brief = briefFile ? readFileSync(briefFile, "utf8") : words.join(" ");
	if (brief.length > 1_048_576) throw new Error("Session brief exceeds 1 MB");
	const recalled =
		verb === "start"
			? await prefixLaneBrief(
					brief,
					scope,
					session.startsWith("codex:") ? "codex" : "claude-code",
				)
			: undefined;
	const note = words.join(" ").trim();
	if (verb === "start") {
		if (!note || !project)
			throw new Error("session start requires a title and --project");
		if (lane) {
			if (!lane.id)
				throw new Error(
					"Another session start is unfinished; inspect the session's Work before retrying",
				);
			if (!lane.phase || lane.phase === "running") {
				work(["heartbeat", lane.id], lane);
				console.log(JSON.stringify({ ...lane, ...recalled }));
				return 0;
			}
			if (lane.phase === "settled")
				throw new Error("Finish session done before starting another session");
		} else {
			// Keep an ambiguous creation receipt for inspection rather than duplicate it.
			writeFileSync(path, JSON.stringify({ starting: true }), {
				flag: "wx",
				mode: 0o600,
			});
			const target = { scope, session };
			const id =
				existing ||
				String(
					work(
						["create", note, "--kind", "coding", "--project", project],
						target,
					).id,
				);
			lane = { id, scope, session, phase: existing ? "accepted" : "created" };
			writeFileSync(path, JSON.stringify(lane), { mode: 0o600 });
		}
		const context = work(["context", lane.id], lane);
		if (context.projectId !== project)
			throw new Error("The session's Work belongs to another project");
		if (lane.phase === "created") {
			if (context.disposition === "proposed")
				work(["accept", lane.id, "--done-when", note], lane);
			lane.phase = "accepted";
			writeFileSync(path, JSON.stringify(lane), { mode: 0o600 });
		}
		const started = work(["start", lane.id, "--lane"], lane);
		lane.projectId = project;
		lane.attemptId = String(
			(started.attempt as Record<string, unknown> | undefined)?.id ?? lane.id,
		);
		lane.repo =
			repoSlug(
				spawnSync("git", ["config", "--get", "remote.origin.url"], {
					encoding: "utf8",
					timeout: 1000,
				}).stdout,
			) ?? briefRepository(brief);
		lane.phase = "running";
		writeFileSync(path, JSON.stringify(lane), { mode: 0o600 });
		console.log(JSON.stringify({ ...lane, ...recalled }));
	} else if (verb === "done" || verb === "fail") {
		if (!lane?.id || !note)
			throw new Error("Session settlement needs a registered session and note");
		if (lane.phase !== "settled") {
			lane.result = work(
				[
					"settle",
					lane.id,
					"--outcome",
					verb === "done" ? "succeeded" : "failed",
					"--note",
					note,
					...commits.flatMap((sha) => ["--commit", sha]),
				],
				lane,
			);
			lane.phase = "settled";
			writeFileSync(path, JSON.stringify(lane), { mode: 0o600 });
		}
		if (verb === "fail" && lane.projectId) {
			const input = {
				eventId: `${lane.attemptId ?? lane.id}:fail`,
				reason: note,
				occurredAt: new Date().toISOString(),
				projectId: lane.projectId,
				repo: lane.repo,
				actor: {
					sessionId: lane.session,
					harness: lane.session.split(":")[0],
					hookTrust: "unknown",
					dispatchPath: "tedix lane start",
					delivery: "unknown",
				},
			};
			const result = command(
				[
					...lane.scope,
					"code",
					`async () => await tedis.record_lesson_incident(${codeModeLiteral(input)})`,
				],
				{ ...process.env, TEDIX_AGENT_SESSION: lane.session },
			);
			if (result.status !== 0)
				console.error(
					"Incident recall unavailable; the failed session is still settled.",
				);
		}
		unlinkSync(path);
		console.log(
			JSON.stringify({ id: lane.id, outcome: verb, result: lane.result }),
		);
	} else if (verb === "heartbeat") {
		if (lane?.id) work(["heartbeat", lane.id], lane);
	} else throw new Error(usage);
	return 0;
}

/** Heartbeat this host's registered lanes without holding up the Stop hook. */
export function heartbeatLaneSession(
	session: string,
	env: NodeJS.ProcessEnv,
): void {
	const dir = join(env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"), "lanes");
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
