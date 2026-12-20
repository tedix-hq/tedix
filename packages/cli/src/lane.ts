import { executorForHost } from "./agent-traits";
import { runSessionProcess } from "./session-run";
import { briefRepository } from "@tedix/context-core/situational-recall";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { repoSlug } from "./hooks/prompt-context-boundary";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { cliTargetError, resolveCliSelectors } from "./organization-target";
import {
	command,
	type Lane,
	lanePath,
	laneUsage,
	prefixLaneBrief,
	runnerUsage,
	schedulerUsage,
	sessionKeyForHost,
	sessionUsage,
	work,
} from "./lane-helpers";

export {
	heartbeatLaneSession,
	laneUsage,
	prefixLaneBrief,
	runnerUsage,
	schedulerUsage,
	sessionKeyForHost,
	sessionUsage,
} from "./lane-helpers";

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
