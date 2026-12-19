import { homedir } from "node:os";
import { join, dirname } from "node:path";
import {
	readFileSync,
	mkdirSync,
	writeFileSync,
	renameSync,
	openSync,
	closeSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { runImportSessions } from "./learn-import";
import { sessionLocator } from "./learn-location";
import { sessionFiles } from "./learn-sessions";
import { memoryNotes, planNotes, planContext } from "./learn-context-notes";
import { defaultOrganizationTarget } from "./agent-context-targets";
import { repositoryTargetsByOrigin } from "./agent-context-git";
import { type Json, extractCandidates } from "./learn-context-candidates";
import { runAnalyzeSessions } from "./learn-analyze";
import { AGENT_IDENTITY_ENV, selfCommand } from "./shared";
import { type ContextDeps, runContext } from "./learn-context";
import {
	codexGoals,
	codexThreadNames,
	contextOptions,
	stateDirectory,
} from "./learn-context-options";

export interface OnboardProgress {
	pid: number;
	args: string[];
	startedAt: string;
	/** Steps finished in this run, so a restarted run skips them. */
	done: Record<string, string>;
	finishedAt?: string;
	exitCode?: number;
}

const ONBOARD_STEPS = ["import", "profile", "analyze", "context"] as const;

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readProgress(path: string): OnboardProgress | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as OnboardProgress;
	} catch {
		return null;
	}
}

function writeProgress(path: string, progress: OnboardProgress) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(progress, null, 2)}\n`, {
		mode: 0o600,
	});
	renameSync(temp, path);
}

/** A detached `tedix learn onboard --worker`, signed in as the member. */
function detachedWorker(args: string[], log: string): number | undefined {
	const [command, prefix] = selfCommand();
	const env = { ...process.env };
	for (const name of AGENT_IDENTITY_ENV) delete env[name];
	mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
	const fd = openSync(log, "a", 0o600);
	try {
		const child = spawn(command, [...prefix, "learn", "onboard", ...args], {
			detached: process.platform !== "win32",
			stdio: ["ignore", fd, fd],
			env,
		});
		child.unref();
		return child.pid;
	} finally {
		closeSync(fd);
	}
}

/**
 * `tedix learn onboard`: what a new member runs once. It starts a background
 * worker and returns; the worker runs, in order, the personal import (lessons
 * only they see), their own section of the shared session lists, and Work
 * context, whose proposals arrive in their Tedix inbox. A worker that stops
 * part way is resumed by the next run, skipping finished steps. --wait runs
 * in the foreground.
 */
export async function runOnboard(
	args: string[],
	deps: ContextDeps = {},
): Promise<number> {
	const write = deps.write ?? ((line: string) => console.log(line));
	const options = contextOptions("learn onboard", args, [
		"--dry-run",
		"--with-model",
		"--no-model",
		"--since",
		"--wait",
		"--worker",
	]);
	if (options.withModel && (!options.dryRun || options.noModel))
		throw new Error(
			"--with-model requires --dry-run and cannot be combined with --no-model",
		);
	if (options.dryRun && !options.withModel) {
		const home = deps.home ?? homedir();
		const targets = deps.targets ?? repositoryTargetsByOrigin();
		const defaultTarget =
			"defaultTarget" in deps
				? deps.defaultTarget
				: defaultOrganizationTarget();
		const plan = planContext({
			files: deps.files ?? sessionFiles(home),
			since: options.since,
			targets,
			defaultTarget,
			titles: codexThreadNames(home),
			goals: await codexGoals(home),
			originOf: deps.originOf,
			read: deps.readFile,
		});
		const notes = planNotes({
			notes: memoryNotes(home),
			targets,
			defaultTarget,
			locate: sessionLocator(deps.originOf),
			unrouted: plan.unrouted,
		});
		write(
			"Local preview: topic candidates from titles only; no model or board matching.",
		);
		for (const key of new Set([...plan.byTarget.keys(), ...notes.keys()])) {
			const sessions = plan.byTarget.get(key)?.sessions ?? [];
			write(
				`${key}: ${sessions.length} sessions (claude-code: ${sessions.filter((s) => s.harness === "claude-code").length}, codex: ${sessions.filter((s) => s.harness === "codex").length}), ${notes.get(key)?.decisions.length ?? 0} preference notes`,
			);
			const candidates = await extractCandidates(
				sessions.filter((s) => s.title).map((s) => ({ ...s, asks: [] })),
				null,
				{ threshold: 0.5, minSessions: 1, confident: 0.8 },
			);
			write(`  Topic candidates (${candidates.length}):`);
			for (const candidate of candidates)
				write(
					`    - ${candidate.title} (${candidate.sessions.length} sessions)`,
				);
		}
		write(`Skipped/unrouted: ${JSON.stringify(plan.unrouted)}`);
		write(
			"Dry run: nothing was saved or sent. For the full preview, use --dry-run --with-model; it takes a few minutes.",
		);
		return 0;
	}
	if (options.dryRun && options.withModel)
		write(
			"Full model preview: this takes a few minutes; nothing will be saved or sent.",
		);
	const stateDir = deps.stateDir ?? stateDirectory();
	const progressPath = join(stateDir, "onboard.json");
	const log = join(stateDir, "onboard.log");
	const alive = deps.alive ?? processAlive;
	const pass = [
		...(options.dryRun ? ["--dry-run"] : []),
		...(options.since ? ["--since", options.since.slice(0, 10)] : []),
	];
	const stepArgs = [...pass, ...(options.noModel ? ["--no-model"] : [])];
	const prior = options.dryRun ? null : readProgress(progressPath);
	if (!options.dryRun && !options.wait && !options.worker) {
		if (prior && !prior.finishedAt && prior.pid && alive(prior.pid)) {
			write(
				`Onboarding is already running (since ${prior.startedAt}). Progress: ${log}`,
			);
			return 0;
		}
		const pid = (deps.startWorker ?? detachedWorker)(
			[...stepArgs, "--worker"],
			log,
		);
		if (!pid) {
			write(
				"Could not start onboarding in the background; run it with --wait.",
			);
			return 2;
		}
		write(
			[
				"Onboarding runs in the background; you can close this terminal.",
				"Next: open Tedix > Work > Needs you; your proposals will arrive in your Tedix inbox there to accept or decline.",
				`Progress: ${log}`,
			].join("\n"),
		);
		return 0;
	}
	// Resume an unfinished run with the same options; otherwise start over.
	const resume =
		prior &&
		!prior.finishedAt &&
		JSON.stringify(prior.args) === JSON.stringify(stepArgs)
			? prior
			: null;
	const progress: OnboardProgress = {
		pid: process.pid,
		args: stepArgs,
		startedAt: resume?.startedAt ?? new Date().toISOString(),
		done: resume?.done ?? {},
	};
	const save = () => {
		if (!options.dryRun) writeProgress(progressPath, progress);
	};
	save();
	const captured = (into: string[]) => ({
		...deps,
		write: (line: string) => into.push(line),
	});
	const steps: Record<(typeof ONBOARD_STEPS)[number], () => Promise<number>> = {
		import: async () => {
			write(
				"1/4 Personal: your decisions and preference notes become lessons only you see.",
			);
			const imported: string[] = [];
			const code = await runImportSessions(
				[...pass, "--json"],
				captured(imported),
			);
			try {
				const report = JSON.parse(imported[imported.length - 1] ?? "{}");
				const results = Object.values<Json>(report.results ?? {});
				const recorded = results.reduce(
					(n, r) => n + Number(r.recorded ?? 0),
					0,
				);
				const lessons = results.reduce(
					(n, r) => n + Number(r.mining?.factsWritten ?? 0),
					0,
				);
				write(
					options.dryRun
						? `    ${report.pairs ?? 0} decisions and ${report.preferenceNotes ?? 0} preference notes found; nothing sent.`
						: `    ${report.pairs ?? 0} decisions and ${report.preferenceNotes ?? 0} notes read, ${recorded} new; ${lessons} lessons written.`,
				);
			} catch {
				write(`    ${imported.join(" ").slice(0, 300)}`);
			}
			return code;
		},
		profile: async () => {
			write(
				"2/4 What Tedix knows about you: a document in your own Tedix space, and three things it can do now.",
			);
			if (options.noModel) {
				write("    Skipped: it needs your local model.");
				return 0;
			}
			const { runProfile } = await import("./learn-profile");
			return runProfile(pass, deps);
		},
		analyze: async () => {
			write(
				"3/4 Your own section of the shared session lists (repeated requests, friction, decisions).",
			);
			const analyzed: string[] = [];
			const code = await runAnalyzeSessions(
				[...stepArgs, "--json"],
				captured(analyzed),
			);
			try {
				const report = JSON.parse(analyzed[analyzed.length - 1] ?? "{}");
				for (const [key, entry] of Object.entries<Json>(report.targets ?? {}))
					write(
						`    ${key}: ${
							Object.entries<Json>(entry.workItems ?? {})
								.map(
									([category, r]) =>
										`${category} ${r.action ?? r.error ?? "?"}`,
								)
								.join(", ") || "nothing sent"
						}`,
					);
			} catch {
				write(`    ${analyzed.join(" ").slice(0, 300)}`);
			}
			return code;
		},
		context: async () => {
			write(
				"4/4 Work context: matched against the board; anything new goes to your Tedix inbox as a proposal.",
			);
			return runContext(stepArgs, deps);
		},
	};
	let exitCode = 0;
	for (const step of ONBOARD_STEPS) {
		if (progress.done[step]) {
			write(`${step}: finished in the earlier run, skipped.`);
			continue;
		}
		const code = await steps[step]();
		exitCode = Math.max(exitCode, code);
		// A failed step stays unfinished, so the next run retries it.
		if (code === 0) progress.done[step] = new Date().toISOString();
		save();
	}
	if (exitCode === 0) progress.finishedAt = new Date().toISOString();
	progress.exitCode = exitCode;
	save();
	write(
		exitCode === 0
			? options.dryRun
				? "Preview finished. Nothing was saved or sent."
				: "Onboarding finished. Next: open Tedix > Work > Needs you and accept or decline your proposals."
			: "Onboarding stopped with errors; run tedix learn onboard again to resume.",
	);
	return exitCode;
}
