import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LOCAL_DEMO_TOKEN } from "@tedix/auth/local-demo";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-identity";
import {
	WORK_DISPATCH_ENTRY,
	type WorkDispatchConfig,
} from "@tedix/api-contract/schemas/os-session-apps";
import {
	streamLocalModelReply,
	type LocalModelProvider,
} from "./local-model-client";
import { askApiKeyModel, type ApiKeyProvider } from "./local-api-keys";
import { log } from "./log";
import { run } from "./shell";

/**
 * A folder on this Mac as a workspace of the local Tedix, and the runner that
 * does its tasks here. Every call goes to the local API on loopback; Claude
 * Code uses the person's own sign-in and a local model answers on its server.
 */
const API = "http://localhost:8790/rpc";
const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const POLL_MS = 5_000;
const HEARTBEAT_MS = 60_000;
const MODEL_TIMEOUT_MS = 10 * 60_000;
const AGENT_TIMEOUT_MS = 30 * 60_000;
const SUMMARY_LIMIT = 10_000;
const LISTING_TIMEOUT_MS = 3_000;

export type FolderWorkspace = {
	workspaceId: string;
	projectId: string;
	appId: string;
};

type CommandSource = { label: string; command: string };
type ApiKeySource = {
	label: string;
	provider: ApiKeyProvider;
	key: string;
	model: string;
};

export type TaskSource =
	| ({ executor: "claude-code" } & CommandSource)
	| ({ executor: "codex" } & CommandSource)
	| ({ executor: "opencode" } & CommandSource)
	| ({ executor: "local-api-anthropic" } & ApiKeySource)
	| ({ executor: "local-api-openai" } & ApiKeySource)
	| {
			executor: "local-model";
			label: string;
			provider: LocalModelProvider;
			port: number;
			model: string;
	  };

type WorkItem = {
	id: string;
	title: string;
	description: string | null;
	disposition: string;
	executorType: string | null;
	executorId: string | null;
	dispatchState: string | null;
};

class LocalApiError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

async function call<T>(
	path: string,
	input: object,
	session?: string,
): Promise<T> {
	const response = await fetch(`${API}/${path}`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${LOCAL_DEMO_TOKEN}`,
			"Content-Type": "application/json",
			...(session ? { [OWNER_HOST_SESSION_HEADER]: session } : {}),
		},
		body: JSON.stringify({ json: input }),
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
	const body = (await response.json().catch(() => ({}))) as {
		json?: { code?: string; message?: string };
	};
	if (!response.ok)
		throw new LocalApiError(
			body.json?.code ?? String(response.status),
			body.json?.message ?? `Local Tedix answered ${response.status}`,
		);
	return body.json as T;
}

const missing = (error: unknown) =>
	error instanceof LocalApiError && error.code === "NOT_FOUND";

/** What the workspace's Tasks app offers under "Run with", in order. */
export function taskChoices(
	sources: readonly TaskSource[],
): NonNullable<WorkDispatchConfig["choices"]> {
	return [
		// The first choice is preselected. Let the person choose before sharing a task.
		{ executor: "human", label: "Me" },
		...sources.map(({ executor, label }) => ({ executor, label })),
	];
}

/**
 * Opens the folder's workspace, creating it on first use: a project for its
 * tasks, a workspace named after the folder, and a Tasks app whose choices
 * are the agents on this Mac. Reuses what `saved` names while it exists.
 */
export async function openFolderWorkspace(
	folder: string,
	sources: readonly TaskSource[],
	saved?: FolderWorkspace,
): Promise<FolderWorkspace> {
	const name = (basename(folder) || folder).slice(0, 100);
	const config: WorkDispatchConfig = {
		version: 1,
		projectId: saved?.projectId ?? "",
		choices: taskChoices(sources),
	};
	if (saved) {
		try {
			await call("projects/get", { id: saved.projectId });
			const { workspace } = await call<{ workspace: { status: string } }>(
				"osWorkspaces/workspaces/get",
				{ workspaceId: saved.workspaceId },
			);
			const current = await call<{
				gadget: { status: string };
				currentRevision: { manifest: { config?: unknown } } | null;
			}>("osWorkspaces/gadgets/get", {
				workspaceId: saved.workspaceId,
				gadgetId: saved.appId,
			});
			if (workspace.status === "active" && current.gadget.status === "active") {
				if (
					JSON.stringify(current.currentRevision?.manifest.config) !==
					JSON.stringify(config)
				)
					await reviseTasksApp(saved, config);
				return saved;
			}
		} catch (error) {
			if (!missing(error)) throw error;
		}
	}

	// One project per folder, so choosing the same folder again finds it.
	const key = `folder-${createHash("sha256").update(folder).digest("hex").slice(0, 12)}`;
	const project = await call<{ id: string }>("projects/create", {
		organizationId: ORGANIZATION_ID,
		key,
		name,
		description: `Tasks for the folder ${folder} on this Mac.`.slice(0, 5000),
	}).catch(async (error: unknown) => {
		const { data } = await call<{ data: { id: string; key: string }[] }>(
			"projects/list",
			{ organizationId: ORGANIZATION_ID, limit: 100 },
		);
		const found = data.find((row) => row.key === key);
		if (!found) throw error;
		return found;
	});
	const { workspace } = await call<{ workspace: { id: string } }>(
		"osWorkspaces/workspaces/create",
		{
			name,
			description:
				`The folder ${folder} on this Mac. Agents on this Mac run its tasks.`.slice(
					0,
					1000,
				),
		},
	);
	await call("osWorkspaces/work/attachProject", {
		workspaceId: workspace.id,
		projectId: project.id,
	});
	const { gadget } = await call<{ gadget: { id: string } }>(
		"osWorkspaces/gadgets/create",
		{
			workspaceId: workspace.id,
			name: "Tasks",
			description: "Post tasks for the agents on this Mac and read results.",
		},
	);
	const opened = {
		workspaceId: workspace.id,
		projectId: project.id,
		appId: gadget.id,
	};
	await reviseTasksApp(opened, { ...config, projectId: project.id });
	return opened;
}

async function reviseTasksApp(
	target: FolderWorkspace,
	config: WorkDispatchConfig,
): Promise<void> {
	await call("osWorkspaces/gadgets/revise", {
		workspaceId: target.workspaceId,
		gadgetId: target.appId,
		manifest: {
			entry: WORK_DISPATCH_ENTRY,
			capabilities: [],
			config: { ...config, projectId: target.projectId },
		},
	});
}

/** The page that opens the workspace with its Tasks app in front. */
export function folderWorkspacePath(target: FolderWorkspace): string {
	return `/workspace/${target.workspaceId}?workpiece=gadget:${target.appId}`;
}

function brief(item: WorkItem): string {
	const description = item.description?.trim();
	return description ? `${item.title}\n\n${description}` : item.title;
}

async function runClaude(
	source: Extract<TaskSource, { executor: "claude-code" }>,
	folder: string,
	item: WorkItem,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const prompt = folderPrompt(item);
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

function folderPrompt(item: WorkItem): string {
	return `This task was posted in the Tedix workspace for this folder.\n\n${brief(item)}\n\nWork in this folder. When you finish, reply with the result for the person who posted the task.`;
}

/**
 * Codex runs with this folder only: no user config (so none of the person's
 * plugins, hooks or MCP servers), no execpolicy rules, a workspace-write
 * sandbox and no saved session.
 */
async function runCodex(
	source: Extract<TaskSource, { executor: "codex" }>,
	folder: string,
	item: WorkItem,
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
				"--ignore-user-config",
				"--ignore-rules",
				"--ephemeral",
				"--skip-git-repo-check",
				"--color",
				"never",
				"--output-last-message",
				reply,
				folderPrompt(item),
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
 * are left out. Bash is denied and sharing is off.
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

/**
 * OpenCode runs on a private server (its background service carries the
 * person's own config) with an empty config folder, so no plugins or MCP
 * servers load. Shell commands are denied; its provider sign-ins stay.
 */
async function runOpenCode(
	source: Extract<TaskSource, { executor: "opencode" }>,
	folder: string,
	item: WorkItem,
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
			permissions: [{ action: "bash", resource: "**", effect: "deny" }],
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
				...(process.env.OPENCODE_MODEL
					? ["--model", process.env.OPENCODE_MODEL]
					: []),
				folderPrompt(item),
			],
			{
				cwd: folder,
				timeoutMs: AGENT_TIMEOUT_MS,
				env,
				signal,
			},
		);
		const text = result.output
			// eslint-disable-next-line no-control-regex
			.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
			// Progress lines ("> build · model", "→ Read file") are not the reply.
			.split(/\r?\n/)
			.filter((line) => !/^\s*(>|→) /.test(line))
			.join("\n")
			.trim();
		return result.ok && text
			? { ok: true, text }
			: {
					ok: false,
					text: `OpenCode stopped without a result. ${text.slice(-2_000)}`,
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
async function modelPrompt(folder: string, item: WorkItem): Promise<string> {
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
	return `You help with a task posted in the Tedix workspace for the folder "${basename(folder)}" on this Mac. You cannot open files.${listing}\n\n${brief(item)}\n\nReply with the result for the person who posted the task.`;
}

async function runApiKey(
	source: Extract<TaskSource, { provider: ApiKeyProvider }>,
	folder: string,
	item: WorkItem,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const content = await modelPrompt(folder, item);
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
	item: WorkItem,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const content = await modelPrompt(folder, item);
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

/**
 * Runs the folder's accepted tasks assigned to an agent on this Mac until
 * `signal` aborts. Each task runs under an Attempt opened for an owner-host
 * Agent-Session of its harness, so the task shows its run and result.
 */
export function runFolderTasks(
	folder: string,
	target: FolderWorkspace,
	sources: readonly TaskSource[],
	signal: AbortSignal,
): void {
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
		const { attempt } = await call<{ attempt: { id: string } }>(
			"workItems/startAttempt",
			{ id: item.id },
			sessionId,
		);
		log(`local tasks: ${source.executor} started task ${item.id}`);
		const rejected = new AbortController();
		const taskSignal = AbortSignal.any([signal, rejected.signal]);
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
		let outcome: { ok: boolean; text: string };
		try {
			taskSignal.throwIfAborted();
			outcome =
				source.executor === "claude-code"
					? await runClaude(source, folder, item, taskSignal)
					: source.executor === "codex"
						? await runCodex(source, folder, item, taskSignal)
						: source.executor === "opencode"
							? await runOpenCode(source, folder, item, taskSignal)
							: source.executor === "local-model"
								? await runModel(source, folder, item, taskSignal)
								: await runApiKey(source, folder, item, taskSignal);
		} catch (error) {
			outcome = {
				ok: false,
				text:
					error instanceof Error ? error.message : "The agent stopped early.",
			};
		} finally {
			clearInterval(heartbeat);
		}
		await pending;
		if (rejected.signal.aborted) return;
		const stopped = signal.aborted;
		try {
			await call(
				"workItems/settleAttempt",
				{
					id: item.id,
					attemptId: attempt.id,
					outcome: stopped ? "cancelled" : outcome.ok ? "succeeded" : "failed",
					summary: stopped
						? "Tedix stopped running tasks in this folder."
						: outcome.text.trim().slice(0, SUMMARY_LIMIT) || "No reply text.",
				},
				sessionId,
			);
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

	const poll = async () => {
		const { data } = await call<{ data: WorkItem[] }>("workItems/list", {
			projectId: target.projectId,
			disposition: "accepted",
			executorType: "external_agent",
			executor: sources.map(({ executor }) => executor),
			dispatchReadyOnly: true,
			limit: 50,
			offset: 0,
		});
		if (signal.aborted) return;
		const now = Date.now();
		for (const item of data) {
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
		while (!signal.aborted) {
			try {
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
