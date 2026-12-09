import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename } from "node:path";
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
const CLAUDE_TIMEOUT_MS = 30 * 60_000;
const MODEL_TIMEOUT_MS = 10 * 60_000;
const SUMMARY_LIMIT = 10_000;

export type FolderWorkspace = {
	workspaceId: string;
	projectId: string;
	appId: string;
};

export type TaskSource =
	| { executor: "claude-code"; label: string; command: string }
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
		...sources.map(({ executor, label }) => ({ executor, label })),
		{ executor: "human", label: "Me" },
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
	const prompt = `This task was posted in the Tedix workspace for this folder.\n\n${brief(item)}\n\nWork in this folder. When you finish, reply with the result for the person who posted the task.`;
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
			timeoutMs: CLAUDE_TIMEOUT_MS,
			onStart: (stop) => signal.addEventListener("abort", stop, { once: true }),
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

async function runModel(
	source: Extract<TaskSource, { executor: "local-model" }>,
	folder: string,
	item: WorkItem,
	signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
	const names = (await readdir(folder).catch(() => []))
		.filter((name) => !name.startsWith("."))
		.slice(0, 100);
	const listing = names.length
		? `Its top level holds: ${names.join(", ")}.`
		: "It looks empty.";
	const content = `You help with a task posted in the Tedix workspace for the folder "${basename(folder)}" on this Mac. You cannot open files. ${listing}\n\n${brief(item)}\n\nReply with the result for the person who posted the task.`;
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
			source.executor === "claude-code"
				? {
						harness: "claude-code",
						harnessVersion: "local",
						modelProvider: "anthropic",
						modelId: "claude-code-subscription",
						modelVersion: "subscription",
					}
				: {
						harness: "local-model",
						harnessVersion: "local",
						modelProvider: source.provider,
						modelId: source.model.slice(0, 200),
						modelVersion: "local",
					},
		);
		sessions.set(source.executor, session.id);
		return session.id;
	};

	const work = async (source: TaskSource, item: WorkItem) => {
		const sessionId = await session(source);
		const { attempt } = await call<{ attempt: { id: string } }>(
			"workItems/startAttempt",
			{ id: item.id },
			sessionId,
		);
		log(`local tasks: ${source.executor} started task ${item.id}`);
		const heartbeat = setInterval(() => {
			void call(
				"workItems/heartbeatAttempt",
				{ id: item.id, attemptId: attempt.id },
				sessionId,
			).catch(() => {});
		}, HEARTBEAT_MS);
		let outcome: { ok: boolean; text: string };
		try {
			outcome =
				source.executor === "claude-code"
					? await runClaude(source, folder, item, signal)
					: await runModel(source, folder, item, signal);
		} catch (error) {
			outcome = {
				ok: false,
				text:
					error instanceof Error ? error.message : "The agent stopped early.",
			};
		} finally {
			clearInterval(heartbeat);
		}
		const stopped = signal.aborted;
		await call(
			"workItems/settleAttempt",
			{
				id: item.id,
				attemptId: attempt.id,
				outcome: stopped ? "cancelled" : outcome.ok ? "succeeded" : "failed",
				summary: stopped
					? "Stopped because Tedix on this Mac closed."
					: outcome.text.trim().slice(0, SUMMARY_LIMIT) || "No reply text.",
			},
			sessionId,
		);
		log(
			`local tasks: ${source.executor} ${outcome.ok ? "finished" : "failed"} task ${item.id}`,
		);
	};

	const poll = async () => {
		const { data } = await call<{ data: WorkItem[] }>("workItems/list", {
			projectId: target.projectId,
			disposition: "accepted",
			limit: 50,
			offset: 0,
		});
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
					// A task this Mac cannot start now waits a minute before the next try.
					refused.set(item.id, Date.now() + 60_000);
					if (error instanceof LocalApiError && error.code === "UNAUTHORIZED")
						sessions.delete(source.executor);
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
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, POLL_MS);
				signal.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						resolve(undefined);
					},
					{ once: true },
				);
			});
		}
	};
	void loop();
}
