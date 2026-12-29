import { setTimeout as delay } from "node:timers/promises";
import type { ListWorkItemAttemptsResult } from "@tedix/api-contract/schemas/work-item-detail";
import type { FolderWorkspace } from "./local-folder-workspace";
import { call } from "./local-rpc";
import type { WorkItem } from "./local-task-discovery";
import type { TaskSource } from "./local-task-sources";

/** What Control Mac says about a request, or an end, of a job. */
export async function answerHandoff(
	handoff: Pick<ReturnType<typeof macHandoff>, "start" | "jobs" | "stop">,
	request: HandoffRequest,
): Promise<string> {
	try {
		if (request.do === "start") {
			const started = await handoff.start(request.job, request.who);
			return "missing" in started
				? started.missing
				: `${started.job.who} has the job: ${started.job.title}`;
		}
		const asked = request.who.toLowerCase();
		const mine = handoff
			.jobs()
			.filter(({ who }) => `${who.toLowerCase()} `.startsWith(`${asked} `));
		if (request.do === "status")
			return mine[0]
				? handoffNews(mine[0])
				: `${request.who} has no job from here.`;
		const open = mine.filter(
			({ state }) => state === "waiting" || state === "running",
		);
		if (!open.length) return `${request.who} has no job to stop.`;
		await Promise.all(open.map(({ id }) => handoff.stop(id)));
		return `Stopping ${open[0]!.who}.`;
	} catch {
		return "Tedix on this Mac did not answer. Try again.";
	}
}

const NEWS: Record<HandedJob["state"], string> = {
	waiting: "will start soon",
	running: "is working on it",
	done: "is done",
	failed: "could not finish",
	stopped: "was stopped",
};

/** "Codex is done: Fix the title. The title is fixed." */
export const handoffNews = ({ who, title, state, answer }: HandedJob) =>
	`${who} ${NEWS[state]}: ${title}${answer ? `\n${answer.slice(0, 300)}` : ""}`;

/** The folder whose tasks run on this Mac now, and who can do them. */
export type OpenFolder = {
	name: string;
	target: FolderWorkspace;
	sources: readonly Pick<TaskSource, "executor" | "label">[];
};

export type HandedJob = {
	id: string;
	title: string;
	/** Who does it, for example "Codex". */
	who: string;
	state: "waiting" | "running" | "done" | "failed" | "stopped";
	/** What the agent answered, once the job has ended. */
	answer?: string;
};

const POLL_MS = 3_000;
const TITLE_LIMIT = 200;
const ENDED = ["failed", "expired", "finished", "cancelled"];

const shortLabel = (label: string) => label.replace(/ on this Mac$/, "");

function findAgent(folder: OpenFolder, who: string) {
	// A local model alone cannot open the folder's files.
	const agents = folder.sources
		.filter(({ executor }) => executor !== "local-model")
		.map(({ executor, label }) => ({ executor, label: shortLabel(label) }));
	const asked = shortLabel(who.trim()).toLowerCase();
	return {
		names: agents.map(({ label }) => label),
		agent:
			asked &&
			agents.find(
				({ executor, label }) =>
					executor === asked ||
					label.toLowerCase() === asked ||
					label.toLowerCase().startsWith(`${asked} `),
			),
	};
}

export type HandoffRequest =
	| { do: "start"; who: string; job: string }
	| { do: "status" | "stop"; who: string };

/**
 * "Ask Codex to fix the title", "What is Codex doing?", "Stop Codex". Only for
 * agents that are here, so other sentences stay normal tasks.
 */
export function handoffRequest(
	text: string,
	agents: readonly string[],
): HandoffRequest | undefined {
	const said = text
		.normalize("NFC")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^(?:(?:hey|ok|okay) )?tedix[,.!]? /i, "")
		.replace(/^(?:please|bitte),? /i, "");
	// "Claude" is enough for "Claude Code".
	const names = agents
		.flatMap((name) => [name, name.split(" ", 1)[0]!])
		.sort((a, b) => b.length - a.length)
		.map((name) => name.replace(/[^\p{L}\p{N} ]/gu, "\\$&"));
	if (!names.length) return undefined;
	const who = `(?<who>${names.join("|")})`;
	const find = (...patterns: string[]) => {
		for (const pattern of patterns) {
			const found = new RegExp(`^${pattern}$`, "i").exec(said)?.groups;
			if (found) return found;
		}
		return undefined;
	};
	const status = find(
		`(?:what(?:'s| is|’s) ${who} doing|how is ${who} (?:doing|getting on)|is ${who} (?:done|finished|ready)(?: yet)?)[?.!]*`,
		`(?:was macht ${who}(?: gerade)?|wie weit ist ${who}|ist ${who} (?:schon )?fertig)[?.!]*`,
	);
	if (status) return { do: "status", who: status.who! };
	const stop = find(
		`(?:stop|cancel) ${who}[.!]*`,
		`(?:stopp?|stoppe|beende) ${who}[.!]*`,
	);
	if (stop) return { do: "stop", who: stop.who! };
	const start = find(
		`(?:ask|tell|get) ${who} to (?<job>.+)`,
		`(?:have|let) ${who} (?<job>.+)`,
		`(?:hand|give) (?:this|it) to ${who}[:,] (?<job>.+)`,
		`lass ${who} (?<job>.+)`,
		`(?:sag|sage|bitte) ${who},? (?:dass (?:er|sie|es) |er soll |sie soll )?(?<job>.+)`,
		`${who} soll (?<job>.+)`,
		`${who}[,:] (?<job>.+)`,
	);
	return start && { do: "start", who: start.who!, job: start.job! };
}

async function lastRun(
	id: string,
): Promise<ListWorkItemAttemptsResult["data"][number] | undefined> {
	const { data } = await call<ListWorkItemAttemptsResult>(
		"workItems/listAttempts",
		{
			id,
			limit: 1,
		},
	);
	return data[0];
}

/**
 * Hands a longer job to a coding app or a tedi while Control Mac goes on
 * listening. Each job is a normal task of the open folder, so it stays on the
 * Tasks page and goes on when Control Mac closes.
 */
export function macHandoff(
	openFolder: () => OpenFolder | undefined,
	/** Called once for each job that ends. */
	ended: (job: HandedJob) => void,
	pollMs = POLL_MS,
) {
	const jobs = new Map<string, HandedJob>();
	const closed = new AbortController();
	const open = ({ state }: HandedJob) =>
		state === "waiting" || state === "running";

	const end = (
		job: HandedJob,
		state: HandedJob["state"],
		answer?: string | null,
	) => {
		if (!open(job)) return;
		job.state = state;
		if (answer) job.answer = answer;
		if (!closed.signal.aborted) ended({ ...job });
	};

	const watch = async (job: HandedJob) => {
		while (open(job) && !closed.signal.aborted) {
			// Tedix may be restarting: a read that fails is tried again.
			const run = await lastRun(job.id).catch(() => undefined);
			if (run && !ENDED.includes(run.runtimeState)) {
				if (job.state === "waiting") job.state = "running";
			} else if (run)
				end(
					job,
					run.outcome === "succeeded"
						? "done"
						: run.outcome === "cancelled"
							? "stopped"
							: "failed",
					run.summary,
				);
			await delay(pollMs, undefined, { signal: closed.signal }).catch(() => {});
		}
	};

	return {
		/** Who can take a job now: the names to offer the person. */
		agents: () => {
			const folder = openFolder();
			return folder ? findAgent(folder, "").names : [];
		},
		/** `job` is what the person asked for, in their words; `who` the agent they named. */
		async start(
			job: string,
			who: string,
		): Promise<{ job: HandedJob } | { missing: string }> {
			const text = job.trim();
			if (!text) return { missing: "What should be done?" };
			const folder = openFolder();
			if (!folder)
				return {
					missing:
						"Choose a folder to work in first. Then a coding app or a tedi can take this.",
				};
			const { agent, names } = findAgent(folder, who);
			if (!agent)
				return {
					missing: names.length
						? `Who should do it: ${new Intl.ListFormat("en", { type: "disjunction" }).format(names)}?`
						: "No coding app or tedi is ready on this Mac yet.",
				};
			const short = !text.includes("\n") && text.length <= TITLE_LIMIT;
			const title = short
				? text
				: `${text
						.split("\n", 1)[0]!
						.trim()
						.slice(0, TITLE_LIMIT - 1)}…`;
			const created = await call<WorkItem>("workItems/create", {
				title,
				...(short ? {} : { description: text.slice(0, 10_000) }),
				executorReference: { type: "external_agent", id: agent.executor },
				projectId: folder.target.projectId,
			});
			await call("workItems/accept", {
				id: created.id,
				expectedWorkItemVersion: created.version,
				acceptanceContract: { version: 1, doneLooksLike: title },
			});
			const handed: HandedJob = {
				id: created.id,
				title,
				who: agent.label,
				state: "waiting",
			};
			jobs.set(handed.id, handed);
			void watch(handed);
			return { job: { ...handed } };
		},
		/** The jobs handed over since Control Mac opened, newest first. */
		jobs: (): HandedJob[] =>
			[...jobs.values()].reverse().map((job) => ({ ...job })),
		/** Stops one job. A job that has not started is taken back. */
		async stop(id: string): Promise<void> {
			const job = jobs.get(id);
			if (!job || !open(job)) return;
			const run = await lastRun(id);
			if (run) {
				// The runner ends the agent; the watch above then reports it.
				if (!ENDED.includes(run.runtimeState))
					await call("workItems/stopAttempt", { id });
				return;
			}
			await call("workItems/cancel", { id, reason: "Stopped by voice." });
			end(job, "stopped");
		},
		/** Stops watching. The jobs themselves go on. */
		close: () => closed.abort(),
	};
}
