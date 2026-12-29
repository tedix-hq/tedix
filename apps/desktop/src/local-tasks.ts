import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { askApiKeyModel, type ApiKeyProvider } from "./local-api-keys";
import type { FolderWorkspace } from "./local-folder-workspace";
import { streamLocalModelReply } from "./local-model-client";
import { SUGGESTED_LOCAL_MODEL } from "@tedix/api-contract/schemas/local-model";
import { call, LocalApiError } from "./local-rpc";
import { listReadyFolderTasks, type WorkItem } from "./local-task-discovery";
import type { TaskSource } from "./local-task-sources";
import type { LocalTaskChat } from "@tedix/api-contract/schemas/local-folder";
import {
	RUN_LEFT_OPEN,
	runTediTask,
	unfinishedTaskChat,
} from "./local-tedi-task";
import { log } from "./log";
import { FOLDER_TASK_START, stopLeftAgents } from "./local-leftovers";
import { run } from "./shell";

const POLL_MS = 5_000;
const HEARTBEAT_MS = 60_000;
const REPORT_MS = 3_000;
const MODEL_TIMEOUT_MS = 10 * 60_000;
const AGENT_TIMEOUT_MS = 30 * 60_000;
const SUMMARY_LIMIT = 10_000;
const LISTING_TIMEOUT_MS = 3_000;
/** How much of an earlier question or answer goes along with a follow-up. */
const EARLIER_LIMIT = 5_000;

function chatOnlyOutcome(model: string) {
	const text = `${model} can chat, but it cannot do tasks. Choose another model in Options, for example ${SUGGESTED_LOCAL_MODEL} in Ollama. Then choose Start again.`;
	return { ok: false, text, hold: text };
}

function brief(item: WorkItem): string {
	const description = item.description?.trim();
	return description ? `${item.title}\n\n${description}` : item.title;
}

/** The task this one follows, as "Make a follow-up task" links it. */
const FOLLOWS = /\]\(\/work\/items\/([0-9a-f-]{36})\)/;

/** The task's text, with the task it follows and that one's answer. */
async function taskText(item: WorkItem): Promise<string> {
	const earlier = FOLLOWS.exec(item.description ?? "")?.[1];
	if (!earlier) return brief(item);
	try {
		const [{ workItem }, { data }] = await Promise.all([
			call<{ workItem: WorkItem }>("workItems/getById", { id: earlier }),
			call<{ data: { outcome: string | null; summary: string | null }[] }>(
				"workItems/listAttempts",
				{ id: earlier, limit: 1 },
			),
		]);
		const answer =
			data[0]?.outcome === "succeeded" ? data[0].summary : undefined;
		return `${brief(item)}\n\n${conversation([{ asked: brief(workItem), answer }], "The earlier task")}`;
	} catch (error) {
		log(
			`local tasks: could not read the task that ${item.id} follows: ${error instanceof Error ? error.message : error}`,
		);
		return brief(item);
	}
}

interface Turn {
	asked: string;
	answer?: string | null;
}

function conversation(turns: readonly Turn[], asked: string): string {
	return turns
		.map(
			(turn) =>
				`${asked}:\n${turn.asked.slice(0, EARLIER_LIMIT)}\n\nThe answer:\n${turn.answer?.trim().slice(0, EARLIER_LIMIT) || "None: it was stopped before it answered."}`,
		)
		.join("\n\n");
}

/** A follow-up for an agent that starts fresh each time: what was said, then what is new. */
function followUpText(turns: readonly Turn[], next: string): string {
	return `${conversation(turns.length > 4 ? [turns[0]!, ...turns.slice(-3)] : turns, "The person asked")}\n\nChanges from before are already in the folder. The person now adds this; do only what it asks:\n${next}`;
}

async function runClaude(
	source: Extract<TaskSource, { executor: "claude-code" }>,
	folder: string,
	task: string,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const prompt = folderPrompt(task);
	const result = await run(
		source.command,
		[
			"-p",
			prompt,
			"--output-format",
			"json",
			"--permission-mode",
			"acceptEdits",
			"--disallowedTools",
			"Bash",
			// Only this task's own work: the folder's own settings, without the
			// person's plugins, hooks and MCP servers, which may call other services.
			"--setting-sources",
			"project,local",
			"--strict-mcp-config",
			"--mcp-config",
			'{"mcpServers":{}}',
		],
		{
			cwd: folder,
			timeoutMs: AGENT_TIMEOUT_MS,
			signal,
		},
	);
	const line = result.output
		.split(/\r?\n/)
		.reverse()
		.find((text) => text.trimStart().startsWith("{"));
	try {
		const parsed = JSON.parse(line ?? "") as {
			is_error?: boolean;
			result?: unknown;
		};
		if (typeof parsed.result === "string" && parsed.result.trim())
			return { ok: result.ok && !parsed.is_error, text: parsed.result };
	} catch {
		/* Not Claude Code's JSON result: report what it printed. */
	}
	return {
		ok: false,
		text: `Claude Code stopped without a result. ${result.output.trim().slice(-2_000)}`,
	};
}

function folderPrompt(task: string): string {
	return `${FOLDER_TASK_START}\n\n${task}\n\nWork in this folder. When you finish, reply with the result for the person who posted the task.`;
}

/**
 * Codex runs with this folder only: no user config (so none of the person's
 * plugins, hooks or MCP servers), no execpolicy rules, a workspace-write
 * sandbox and no saved session. Without "never", Codex approves its own
 * requests to leave that sandbox, and writes outside the folder.
 */
async function runCodex(
	source: Extract<TaskSource, { executor: "codex" }>,
	folder: string,
	task: string,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const scratch = await mkdtemp(join(tmpdir(), "tedix-codex-"));
	const reply = join(scratch, "reply.txt");
	try {
		const result = await run(
			source.command,
			[
				"exec",
				"--cd",
				folder,
				"--sandbox",
				"workspace-write",
				"--config",
				'approval_policy="never"',
				"--ignore-user-config",
				"--ignore-rules",
				"--ephemeral",
				"--skip-git-repo-check",
				"--color",
				"never",
				"--output-last-message",
				reply,
				`${folderPrompt(task)} You can write only in this folder and your commands have no internet. If the task needs more, do not search for a way around it: say what is missing and why.`,
			],
			{
				cwd: folder,
				timeoutMs: AGENT_TIMEOUT_MS,
				signal,
			},
		);
		const text = (await readFile(reply, "utf8").catch(() => "")).trim();
		if (text) return { ok: result.ok, text };
		return {
			ok: false,
			text: `Codex stopped without a result. ${result.output.trim().slice(-2_000)}`,
		};
	} finally {
		await rm(scratch, { recursive: true, force: true }).catch(() => {});
	}
}

/** JSON with comments and trailing commas, as OpenCode's config files allow. */
function parseJsonc(text: string): unknown {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 1;
		} else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * The person's own OpenCode config without what could reach other services:
 * their providers, model and permissions stay, so their sign-ins still work;
 * plugins and MCP servers (and the config folder's plugin and command files)
 * are left out.
 */
async function isolatedOpenCodeConfig(scratch: string): Promise<string> {
	let base: Record<string, unknown> = {};
	for (const name of ["opencode.jsonc", "opencode.json"]) {
		try {
			const parsed = parseJsonc(
				await readFile(join(homedir(), ".config", "opencode", name), "utf8"),
			);
			if (parsed && typeof parsed === "object") {
				base = parsed as Record<string, unknown>;
				break;
			}
		} catch {
			/* No such file, or one this reader cannot parse: run without it. */
		}
	}
	for (const key of [
		"mcp",
		"plugin",
		"plugins",
		"command",
		"commands",
		"hooks",
	])
		delete base[key];
	const file = join(scratch, "opencode.json");
	await writeFile(file, JSON.stringify(base), { mode: 0o600 });
	return file;
}

/** The agent's last message and any error, from OpenCode's one event a line. */
export function openCodeAnswer(output: string): {
	text: string;
	error: string;
} {
	let message: unknown;
	let text = "";
	let error = "";
	for (const line of output.split(/\r?\n/)) {
		if (!line.startsWith("{")) continue;
		try {
			const event = JSON.parse(line) as {
				type?: string;
				part?: { messageID?: unknown; text?: unknown };
				error?: { message?: unknown };
			};
			if (event.type === "error" || event.type === "retry")
				error = String(event.error?.message ?? "");
			if (event.type !== "text" || typeof event.part?.text !== "string")
				continue;
			text =
				event.part.messageID === message
					? `${text}\n\n${event.part.text}`
					: event.part.text;
			message = event.part.messageID;
		} catch {
			/* Not an event. */
		}
	}
	return { text: text.trim(), error };
}

/**
 * OpenCode runs on a private server (its background service carries the
 * person's own config) with an empty config folder, so no plugins or MCP
 * servers load. Shell commands and files outside the folder are denied, for its
 * helper agents too; its provider sign-ins stay.
 */
async function runOpenCode(
	source: Extract<TaskSource, { executor: "opencode" }>,
	folder: string,
	task: string,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const scratch = await mkdtemp(join(tmpdir(), "tedix-opencode-"));
	const env: Record<string, string> = {
		XDG_CONFIG_HOME: scratch,
		OPENCODE_CONFIG_PROJECT_DISABLE: "1",
		OPENCODE_DISABLE_CLAUDE_CODE: "1",
		OPENCODE_DISABLE_AUTOUPDATE: "1",
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			share: "disabled",
			// The last rule for an action counts, so these stand above the person's own.
			permissions: [
				{ action: "shell", resource: "*", effect: "deny" },
				{ action: "external_directory", resource: "*", effect: "deny" },
			],
		}),
	};
	try {
		env.OPENCODE_CONFIG = await isolatedOpenCodeConfig(scratch);
		const result = await run(
			source.command,
			[
				"run",
				"--standalone",
				"--auto",
				"--format",
				"json",
				...(process.env.OPENCODE_MODEL
					? ["--model", process.env.OPENCODE_MODEL]
					: []),
				folderPrompt(task),
			],
			{
				cwd: folder,
				timeoutMs: AGENT_TIMEOUT_MS,
				env,
				signal,
			},
		);
		const { text, error } = openCodeAnswer(result.output);
		return result.ok && text
			? { ok: true, text }
			: {
					ok: false,
					// Version 1 does not know --standalone and prints its help.
					text: result.output.includes("opencode run [message")
						? "This OpenCode is too old for tasks from Tedix. Update it to version 2, then run the task again."
						: `OpenCode stopped without a result. ${error || text.slice(-2_000)}`,
				};
	} finally {
		await rm(scratch, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * The prompt for a model that cannot open files, with the folder's top-level
 * names. macOS holds a read of Downloads, Desktop or Documents until the
 * person answers its privacy prompt, so the listing gives up after a moment
 * and the task goes on without it.
 */
async function modelPrompt(folder: string, task: string): Promise<string> {
	const names = await Promise.race([
		readdir(folder).catch(() => null),
		new Promise<null>((resolve) =>
			setTimeout(resolve, LISTING_TIMEOUT_MS, null),
		),
	]);
	const visible = names?.filter((name) => !name.startsWith(".")).slice(0, 100);
	const listing = !visible
		? ""
		: visible.length
			? ` Its top level holds: ${visible.join(", ")}.`
			: " It looks empty.";
	return `You help with a task posted in the Tedix workspace for the folder "${basename(folder)}" on this Mac. You cannot open files.${listing}\n\n${task}\n\nReply with the result for the person who posted the task.`;
}

async function runApiKey(
	source: Extract<TaskSource, { provider: ApiKeyProvider }>,
	folder: string,
	task: string,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const content = await modelPrompt(folder, task);
	const text = await askApiKeyModel(
		source,
		content.slice(0, 48_000),
		AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
	);
	return { ok: true, text };
}

async function runModel(
	source: Extract<TaskSource, { executor: "local-model" }>,
	folder: string,
	task: string,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const content = await modelPrompt(folder, task);
	const text = await streamLocalModelReply(
		{
			provider: source.provider,
			port: source.port,
			model: source.model,
			messages: [{ role: "user", content: content.slice(0, 48_000) }],
		},
		() => {},
		AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
	);
	return { ok: true, text };
}

/** Who the owner-host Agent-Session says ran the task: one session per harness. */
function sessionIdentity(source: TaskSource) {
	switch (source.executor) {
		case "claude-code":
			return {
				harness: "claude-code",
				harnessVersion: "local",
				modelProvider: "anthropic",
				modelId: "claude-code-subscription",
				modelVersion: "subscription",
			};
		case "codex":
			return {
				harness: "codex",
				harnessVersion: "local",
				modelProvider: "openai",
				modelId: "codex-subscription",
				modelVersion: "subscription",
			};
		case "opencode":
			return {
				harness: "opencode",
				harnessVersion: "local",
				modelProvider: "opencode",
				modelId: "opencode-configured",
				modelVersion: "local",
			};
		case "local-api-anthropic":
		case "local-api-openai":
			return {
				harness: source.executor,
				harnessVersion: "local",
				modelProvider: source.provider,
				modelId: source.model.slice(0, 200),
				modelVersion: "api-key",
			};
		case "tedi":
			return {
				harness: "tedi",
				harnessVersion: "local",
				modelProvider: "local",
				modelId: source.model.slice(0, 200),
				modelVersion: "local",
			};
		case "local-model":
			return {
				harness: "local-model",
				harnessVersion: "local",
				modelProvider: source.provider,
				modelId: source.model.slice(0, 200),
				modelVersion: "local",
			};
	}
}

function newTaskChat(workspaceId: string): LocalTaskChat {
	const chatId = randomUUID();
	return { workspaceId, chatId, turnId: chatId };
}

/** Sends a run's steps to its task and collects Stop and follow-ups from it. */
function runReport(
	id: string,
	attemptId: string,
	sessionId: string,
	onStop: () => void,
) {
	const steps: { seq: number; at: number; kind: string; text: string }[] = [];
	const followUps: { id: string; body: string }[] = [];
	let onInterrupt: (() => void) | undefined;
	const seen = new Set<string>();
	let applied: string[] = [];
	let seq = 0;
	let sending: Promise<void> | undefined;
	const send = async () => {
		const batch = steps.slice(0, 50);
		const done = applied;
		const { pending } = await call<{
			pending: {
				id: string;
				kind: string;
				body: string;
				interrupt?: boolean;
			}[];
		}>(
			"workItems/appendAttemptSteps",
			{ id, attemptId, steps: batch, appliedMessageIds: done.slice(0, 50) },
			sessionId,
		);
		steps.splice(0, batch.length);
		applied = applied.filter((message) => !done.includes(message));
		for (const message of pending) {
			if (seen.has(message.id)) continue;
			seen.add(message.id);
			if (message.kind === "stop") {
				applied.push(message.id);
				onStop();
			} else {
				followUps.push(message);
				if (message.interrupt) onInterrupt?.();
			}
		}
	};
	const flush = () =>
		(sending ??= send()
			// A report that fails is sent again; the heartbeat says when a run is lost.
			.catch(() => {})
			.finally(() => {
				sending = undefined;
			}));
	const timer = setInterval(() => void flush(), REPORT_MS);
	return {
		step(text: string, kind = "tool") {
			steps.push({
				seq: ++seq,
				at: Date.now(),
				kind,
				text: text.slice(0, 500),
			});
		},
		/** Called when a follow-up should not wait for the current answer. */
		set interrupted(listener: () => void) {
			onInterrupt = listener;
		},
		/** The next follow-up, after a last look for one sent just now. */
		async takeFollowUp() {
			await sending;
			await flush();
			const next = followUps.shift();
			if (next) applied.push(next.id);
			return next;
		},
		async end() {
			clearInterval(timer);
			await sending;
			if (steps.length || applied.length) await flush();
		},
	};
}

function answer(
	source: Exclude<TaskSource, { executor: "tedi" }>,
	folder: string,
	task: string,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	switch (source.executor) {
		case "claude-code":
			return runClaude(source, folder, task, signal);
		case "codex":
			return runCodex(source, folder, task, signal);
		case "opencode":
			return runOpenCode(source, folder, task, signal);
		case "local-model":
			return runModel(source, folder, task, signal);
		default:
			return runApiKey(source, folder, task, signal);
	}
}

/**
 * Does the task, then each follow-up sent to the run. No agent here keeps a
 * session, so a follow-up starts it again with what was asked and answered.
 */
async function answerWithFollowUps(
	source: Exclude<TaskSource, { executor: "tedi" }>,
	folder: string,
	task: string,
	run: ReturnType<typeof runReport>,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const turns: Turn[] = [];
	let asked = task;
	for (;;) {
		const interrupt = new AbortController();
		run.interrupted = () => interrupt.abort();
		const outcome = await answer(
			source,
			folder,
			turns.length ? followUpText(turns, asked) : asked,
			AbortSignal.any([signal, interrupt.signal]),
		).catch((error: unknown) => ({
			ok: false,
			text: error instanceof Error ? error.message : "The agent stopped early.",
		}));
		if (signal.aborted) return outcome;
		const next = await run.takeFollowUp();
		if (!next || signal.aborted) return outcome;
		// The task page keeps the last answer; the earlier ones stay in its steps.
		if (!interrupt.signal.aborted) run.step(outcome.text, "message");
		turns.push({
			asked,
			answer: interrupt.signal.aborted ? undefined : outcome.text,
		});
		asked = next.body;
	}
}

/** A run whose end is not saved yet. */
export interface OpenRun {
	id: string;
	attemptId: string;
	sessionId: string;
}

interface FolderTaskHooks {
	needsApproval?: (item: WorkItem, chat: LocalTaskChat) => void;
	/** Kept over a restart, so that a run the app left behind ends at once. */
	openRuns?: { read(): OpenRun[]; write(runs: OpenRun[]): void };
}

/**
 * Runs the folder's accepted tasks assigned to an agent on this Mac until
 * `signal` aborts. Each task runs under an Attempt opened for an owner-host
 * Agent-Session of its harness, so the task shows its run and result.
 */
export function runFolderTasks(
	folder: string,
	target: FolderWorkspace,
	getSources: () => readonly TaskSource[] | Promise<readonly TaskSource[]>,
	signal: AbortSignal,
	{ needsApproval, openRuns }: FolderTaskHooks = {},
): void {
	const remember = (run: OpenRun) => openRuns?.write([...openRuns.read(), run]);
	const forget = (attemptId: string) =>
		openRuns?.write(
			openRuns.read().filter((run) => run.attemptId !== attemptId),
		);
	const sessions = new Map<string, string>();
	const busy = new Set<string>();
	const refused = new Map<string, number>();
	let lastProblem = 0;

	const session = async (source: TaskSource) => {
		const known = sessions.get(source.executor);
		if (known) return known;
		const { session } = await call<{ session: { id: string } }>(
			"externalAgentIdentity/openOwnerHostSession",
			sessionIdentity(source),
		);
		sessions.set(source.executor, session.id);
		return session.id;
	};

	const backOff = (source: TaskSource, item: WorkItem, error: unknown) => {
		refused.set(item.id, Date.now() + 60_000);
		if (error instanceof LocalApiError && error.code === "UNAUTHORIZED")
			sessions.delete(source.executor);
	};

	const work = async (source: TaskSource, item: WorkItem) => {
		const sessionId = await session(source);
		if (signal.aborted) return;
		const chat =
			source.executor === "tedi"
				? ((await unfinishedTaskChat(item.id)) ??
					newTaskChat(target.workspaceId))
				: undefined;
		const { attempt } = await call<{ attempt: { id: string } }>(
			"workItems/startAttempt",
			{
				id: item.id,
				// The answer is for the person: the task page shows all of it.
				metadata: { showsAnswer: true, ...(chat && { localChat: chat }) },
			},
			sessionId,
		);
		log(`local tasks: ${source.executor} started task ${item.id}`);
		remember({ id: item.id, attemptId: attempt.id, sessionId });
		const rejected = new AbortController();
		const stop = new AbortController();
		const left = AbortSignal.any([signal, rejected.signal]);
		const taskSignal = AbortSignal.any([left, stop.signal]);
		const run = runReport(item.id, attempt.id, sessionId, () => stop.abort());
		if (source.executor === "tedi")
			run.step(
				`Started tedi local on this Mac with model ${source.model}`,
				"started",
			);
		let pending: Promise<void> | undefined;
		const heartbeat = setInterval(() => {
			if (pending || taskSignal.aborted) return;
			pending = call<void>(
				"workItems/heartbeatAttempt",
				{ id: item.id, attemptId: attempt.id },
				sessionId,
			)
				.catch((error: unknown) => {
					if (
						!(error instanceof LocalApiError) ||
						!["CONFLICT", "409", "STALE_ATTEMPT"].includes(error.code)
					)
						return;
					clearInterval(heartbeat);
					rejected.abort();
					log(
						`local tasks: stopped task ${item.id} because Attempt ${attempt.id} is no longer current`,
					);
				})
				.finally(() => {
					pending = undefined;
				});
		}, HEARTBEAT_MS);
		let outcome: { ok: boolean; text: string; hold?: string };
		try {
			taskSignal.throwIfAborted();
			const text = await taskText(item);
			outcome =
				source.executor === "tedi"
					? source.chatOnly
						? chatOnlyOutcome(source.model)
						: await runTediTask({
								chat: chat!,
								text,
								stop: stop.signal,
								leave: left,
								step: run.step,
								needsApproval: (at) => needsApproval?.(item, at),
								takeFollowUp: run.takeFollowUp,
							})
					: await answerWithFollowUps(source, folder, text, run, taskSignal);
		} catch (error) {
			outcome = {
				ok: false,
				text:
					error instanceof Error ? error.message : "The agent stopped early.",
			};
		} finally {
			clearInterval(heartbeat);
		}
		await Promise.all([pending, run.end()]);
		if (rejected.signal.aborted) return forget(attempt.id);
		const stopped = signal.aborted || stop.signal.aborted;
		try {
			await call(
				"workItems/settleAttempt",
				{
					id: item.id,
					attemptId: attempt.id,
					outcome:
						stopped || outcome.hold
							? "cancelled"
							: outcome.ok
								? "succeeded"
								: "failed",
					summary: stopped
						? stop.signal.aborted
							? "Stopped from the task."
							: RUN_LEFT_OPEN
						: outcome.text.trim().slice(0, SUMMARY_LIMIT) || "No reply text.",
				},
				sessionId,
			);
			forget(attempt.id);
			if (outcome.hold && !stopped)
				await call("workItems/updateSpecification", {
					id: item.id,
					expectedWorkItemVersion: item.version,
					laneDispatch: { state: "held", reason: outcome.hold },
				});
		} catch (error) {
			backOff(source, item, error);
			log(
				`local tasks: could not save the result of task ${item.id}: ${error instanceof Error ? error.message : error}`,
			);
			return;
		}
		log(
			`local tasks: ${source.executor} ${outcome.ok ? "finished" : "failed"} task ${item.id}`,
		);
	};

	const closeLeftRuns = async () => {
		const runs = openRuns?.read() ?? [];
		if (runs.length) await stopLeftAgents();
		for (const { sessionId, ...run } of runs) {
			await call(
				"workItems/settleAttempt",
				{ ...run, outcome: "cancelled", summary: RUN_LEFT_OPEN },
				sessionId,
			).catch((error: unknown) => {
				// An answer means that this run has ended some other way.
				if (!(error instanceof LocalApiError)) throw error;
			});
			forget(run.attemptId);
		}
	};

	const poll = async () => {
		const sources = await getSources();
		if (!sources.length || signal.aborted) return;
		const items = await listReadyFolderTasks(target.projectId, sources);
		if (signal.aborted) return;
		const now = Date.now();
		for (const item of items) {
			const source = sources.find(
				({ executor }) =>
					item.executorType === "external_agent" &&
					item.executorId === executor,
			);
			if (
				!source ||
				busy.has(source.executor) ||
				item.dispatchState !== "ready" ||
				(refused.get(item.id) ?? 0) > now
			)
				continue;
			busy.add(source.executor);
			void work(source, item)
				.catch((error: unknown) => {
					backOff(source, item, error);
					log(
						`local tasks: task ${item.id} did not start: ${error instanceof Error ? error.message : error}`,
					);
				})
				.finally(() => busy.delete(source.executor));
		}
	};

	const loop = async () => {
		let closed = false;
		while (!signal.aborted) {
			try {
				if (!closed) await closeLeftRuns();
				closed = true;
				await poll();
			} catch (error) {
				// The local stack may be starting or gone; say so at most once a minute.
				if (Date.now() - lastProblem > 60_000) {
					lastProblem = Date.now();
					log(
						`local tasks: could not read tasks: ${error instanceof Error ? error.message : error}`,
					);
				}
			}
			await delay(POLL_MS, undefined, { signal }).catch(() => {});
		}
	};
	void loop();
}
