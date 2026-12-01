import { parseThreadHostModel } from "@tedix/api-contract/schemas/runner-policy";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { laneChildEnv } from "../../lane-child-env";
import { laneCommand } from "../../lane-command";
import {
	type ThreadHostAdapter,
	type ThreadHostTurnReceipt,
} from "../../thread-host";

const compatibility = "0.1.13";
const requestTimeout = 15_000;
const readInterval = 5_000;
const providerId = z
	.string()
	.regex(/^[\w.-]+$/)
	.max(80);
const id = z
	.string()
	.regex(/^[\w:-]+$/)
	.max(200);
const runIdSchema = z
	.string()
	.regex(/^(?:[\w:-]|%[\da-fA-F]{2})+$/)
	.max(200);

type Options = Parameters<ThreadHostAdapter["start"]>[2];

function t3Selection(value: string | undefined, options?: Options) {
	const { provider, model } = parseThreadHostModel(value);
	return {
		instanceId: provider,
		model,
		...(options && {
			options: Object.entries(options).map(([id, value]) => ({ id, value })),
		}),
	};
}

export function t3Command(env = process.env) {
	const local = join(homedir(), ".local", "bin", "t3");
	return env.T3CODE_CLI_PATH || (existsSync(local) ? local : "t3");
}

async function t3Cli(args: string[], cwd?: string, input?: string) {
	const result = await laneCommand(
		t3Command(),
		args,
		{
			cwd,
			env: laneChildEnv(),
			timeout: requestTimeout,
			killSignal: "SIGKILL",
		},
		input,
	);
	if (result.error?.code === "ENOENT") throw new Error("T3 CLI is missing");
	if (result.status !== 0)
		throw new Error(
			result.stderr
				.split("\n")
				.find((line) => !line.startsWith("[") && line.trim())
				?.slice(0, 350) ?? `T3 ${args.slice(0, 2).join(" ")} failed`,
		);
	return result.stdout.trim();
}

async function t3Endpoint() {
	const version = await t3Cli(["--version"]);
	if (version !== `t3 v${compatibility}`)
		throw new Error(
			`T3 CLI ${compatibility} required (found ${version || "unknown"})`,
		);
	const root = process.env.T3CODE_HOME || join(homedir(), ".t3");
	let runtime: { origin: string; serverVersion: string };
	try {
		runtime = z
			.object({ origin: z.url(), serverVersion: z.string() })
			.parse(
				JSON.parse(
					readFileSync(join(root, "userdata", "server-runtime.json"), "utf8"),
				),
			);
	} catch {
		throw new Error(
			"No running T3 server found. Open T3 Code or run t3 serve.",
		);
	}
	const url = new URL(runtime.origin);
	if (
		url.protocol !== "http:" ||
		!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
		url.username ||
		url.password ||
		!url.port
	)
		throw new Error("T3 must advertise a local loopback server");
	if (runtime.serverVersion !== compatibility)
		throw new Error(
			`T3 server ${compatibility} required (found ${runtime.serverVersion})`,
		);
	url.protocol = "ws:";
	url.pathname = "/ws";
	url.search = "?orchestrationProtocol=2";
	return url;
}

/** Uses a temporary local client with only orchestration access. */
async function t3Rpc(
	endpoint: URL,
	tag: string,
	payload: object,
	mode: "read" | "snapshot" | "write" = "read",
) {
	const auth = z
		.object({ sessionId: id, token: z.string().min(1) })
		.parse(
			JSON.parse(
				await t3Cli([
					"auth",
					"session",
					"issue",
					"--ttl",
					"1m",
					"--label",
					"Tedix runner",
					"--scope",
					"orchestration:read",
					...(mode === "write" ? ["--scope", "orchestration:operate"] : []),
					"--json",
				]),
			),
		);
	try {
		return await new Promise<unknown>((resolve, reject) => {
			const socket = new WebSocket(endpoint, {
				headers: { Authorization: `Bearer ${auth.token}` },
			});
			const finish = (error?: string, value?: unknown) => {
				clearTimeout(timer);
				socket.onclose = null;
				socket.close();
				if (error) reject(new Error(error));
				else resolve(value);
			};
			const timer = setTimeout(
				() => finish("T3 server did not answer"),
				requestTimeout,
			);
			socket.onopen = () =>
				socket.send(
					JSON.stringify({
						_tag: "Request",
						id: "1",
						tag,
						payload,
						headers: [],
					}),
				);
			socket.onmessage = ({ data }) => {
				try {
					const message = JSON.parse(String(data));
					if (message.requestId !== "1") return;
					if (message._tag === "Exit")
						return message.exit?._tag === "Success"
							? finish(undefined, message.exit.value)
							: finish(`T3 server refused ${tag}`);
					if (message._tag === "Chunk" && mode === "snapshot")
						finish(undefined, message.values?.[0]);
				} catch {
					finish("T3 server returned an invalid response");
				}
			};
			socket.onerror = () => finish("T3 server is unreachable");
			socket.onclose = () => finish("T3 server closed the connection");
		});
	} finally {
		await t3Cli(["auth", "session", "revoke", auth.sessionId]).catch(() => {
			// The bearer expires after one minute even if revocation is unreachable.
		});
	}
}

const usageWindow = z.object({
	usedPercent: z.number().min(0).max(100),
	label: z.string().optional(),
	name: z.string().optional(),
	resetsAt: z.string().nullish(),
	modelIds: z.array(z.string()).optional(),
	providerIds: z.array(z.string()).optional(),
});
const configSchema = z.object({
	environment: z.object({
		environmentId: id,
		capabilities: z.object({ serverBrowser: z.boolean().optional() }),
	}),
	providers: z.array(
		z.object({
			instanceId: providerId,
			installed: z.boolean(),
			enabled: z.boolean(),
			status: z.string(),
			auth: z.object({ status: z.string() }).optional(),
			usageLimits: z
				.object({
					checkedAt: z.string(),
					windows: z.array(usageWindow),
					zeroSpendCap: z.boolean().optional(),
				})
				.optional(),
		}),
	),
});
export type T3Config = z.infer<typeof configSchema>;

export async function probeT3() {
	const endpoint = await t3Endpoint();
	const config = await t3Rpc(endpoint, "server.getConfig", {});
	return configSchema.parse(config);
}

export function t3Headroom(
	provider: T3Config["providers"][number] | undefined,
	model: string,
	now: number,
	maxAgeMs: number,
) {
	const usage = provider?.usageLimits;
	if (!provider || !usage) return undefined;
	const checkedAt = Date.parse(usage.checkedAt);
	if (!Number.isFinite(checkedAt) || checkedAt > now) return undefined;
	if (usage.zeroSpendCap && now - checkedAt <= maxAgeMs) return 0;
	const active = usage.windows.filter((window) => {
		const reset = Date.parse(window.resetsAt ?? "");
		return (
			(!window.modelIds || window.modelIds.includes(model)) &&
			(!window.providerIds ||
				window.providerIds.includes(provider.instanceId)) &&
			(Number.isFinite(reset) ? reset > now : now - checkedAt <= maxAgeMs)
		);
	});
	if (!active.length) return undefined;
	return Math.min(...active.map(({ usedPercent }) => 100 - usedPercent));
}

const threadSchema = z.object({
	thread: z.object({
		threadId: id,
		link: z.string().optional(),
		status: z.enum([
			"idle",
			"preparing",
			"queued",
			"starting",
			"running",
			"waiting",
			"completed",
			"interrupted",
			"failed",
			"cancelled",
			"rolled_back",
		]),
		latestRunId: runIdSchema.nullable(),
		activeRunId: runIdSchema.nullable(),
		providerInstanceId: providerId,
		model: z.string(),
		worktreePath: z.string().nullable(),
		pendingRequestCount: z.number(),
	}),
	messages: z.array(
		z.object({
			role: z.string(),
			runId: runIdSchema.nullable(),
			text: z.string(),
		}),
	),
	error: z.string().nullable(),
});
export type T3ThreadState = z.infer<typeof threadSchema>;

export async function showT3Thread(threadId: string, messages = 4) {
	const state = threadSchema.parse(
		JSON.parse(
			await t3Cli([
				"thread",
				"show",
				"--json",
				"--messages",
				String(messages),
				id.parse(threadId),
			]),
		),
	);
	if (state.thread.threadId !== threadId)
		throw new Error("T3 returned another thread");
	return state;
}

/** Allocate an idle thread. The CLI's thread start immediately prompts the model. */
export async function createT3LaneThread(
	source: string,
	worktree: string,
	model: string | undefined,
	options: Options | undefined,
	title: string,
	resume?: string,
) {
	const endpoint = await t3Endpoint();
	const selected = t3Selection(model, options);
	const threadId = resume ?? randomUUID();
	if (!resume) {
		const shell = await t3Rpc(
			endpoint,
			"orchestration.subscribeShell",
			{},
			"snapshot",
		);
		const projects = z
			.object({
				snapshot: z.object({
					projects: z.array(
						z.object({
							id,
							workspaceRoot: z.string(),
						}),
					),
				}),
			})
			.parse(shell).snapshot.projects;
		const git = await laneCommand(
			"git",
			["worktree", "list", "--porcelain", "-z"],
			{
				cwd: source,
				env: laneChildEnv(),
				timeout: requestTimeout,
			},
		);
		const checkouts = new Set(
			git.stdout
				.split("\0")
				.filter((line) => line.startsWith("worktree "))
				.map((line) => line.slice("worktree ".length))
				.filter(existsSync)
				.map((path) => realpathSync(path)),
		);
		const project = projects.find(
			(row) =>
				existsSync(row.workspaceRoot) &&
				checkouts.has(realpathSync(row.workspaceRoot)),
		);
		if (!project)
			throw new Error("Add this repository as a project in T3 Code");
		await t3Rpc(
			endpoint,
			"orchestration.launchThread",
			{
				commandId: randomUUID(),
				threadId,
				projectId: project.id,
				title: title.slice(0, 80),
				modelSelection: selected,
				runtimeMode: "auto",
				interactionMode: "default",
				workspaceStrategy: {
					type: "existing_worktree",
					worktreePath: realpathSync(worktree),
				},
			},
			"write",
		);
	}
	const { thread } = await showT3Thread(threadId, 0);
	if (
		!thread.worktreePath ||
		realpathSync(thread.worktreePath) !== realpathSync(worktree) ||
		thread.providerInstanceId !== selected.instanceId ||
		thread.model !== selected.model ||
		(!resume && thread.latestRunId)
	)
		throw new Error(
			"T3 thread does not match the selected worktree, provider and model",
		);
	return {
		thread: { id: threadId, cliVersion: compatibility },
		model: thread.model,
		modelProvider: thread.providerInstanceId,
	};
}

export async function startT3LaneThread(
	cwd: string,
	model: string,
	options: Options,
	brief: string,
) {
	await t3Endpoint();
	const selected = t3Selection(model, options);
	return z
		.object({ threadId: id, runId: runIdSchema, link: z.string().optional() })
		.parse(
			JSON.parse(
				await t3Cli(
					[
						"thread",
						"start",
						"--json",
						"--worktree",
						"HEAD",
						"--provider",
						selected.instanceId,
						"--model",
						selected.model,
						...Object.entries(options).flatMap(([key, value]) => [
							"--option",
							`${key}=${value}`,
						]),
						cwd,
						"-",
					],
					cwd,
					brief,
				),
			),
		);
}

export async function sendT3Turn(threadId: string, brief: string) {
	return z
		.object({ runId: runIdSchema })
		.parse(
			JSON.parse(
				await t3Cli(
					["thread", "send", "--json", id.parse(threadId), "-"],
					undefined,
					brief,
				),
			),
		).runId;
}

export async function interruptT3Turn(threadId: string, runId: string) {
	const endpoint = await t3Endpoint();
	await t3Rpc(
		endpoint,
		"orchestration.dispatchCommand",
		{
			type: "run.interrupt",
			commandId: randomUUID(),
			threadId,
			runId,
			holdQueue: true,
		},
		"write",
	);
}

export function t3TurnResult(state: T3ThreadState, runId: string) {
	const { thread } = state;
	if (thread.latestRunId !== runId)
		throw new Error(
			"T3 thread has a different latest run; its result cannot settle this Attempt",
		);
	if (thread.status === "completed" && thread.activeRunId === null) {
		const message = state.messages
			.filter((row) => row.role === "assistant" && row.runId === runId)
			.at(-1);
		if (!message)
			throw new Error("T3 completed without an answer for this run");
		return { exit: 0, message: message.text };
	}
	if (
		["failed", "interrupted", "cancelled", "rolled_back"].includes(
			thread.status,
		)
	)
		return { exit: 1, message: state.error ?? `T3 run ${thread.status}` };
	if (thread.status === "waiting" && thread.pendingRequestCount > 0)
		return {
			exit: 2,
			message: "T3 is waiting for a provider request in its thread",
		};
}

const watches = new Set<() => void>();
let watchTimer: ReturnType<typeof setInterval> | undefined;

/** All native threads share one refresh clock; each read finishes before another starts. */
export function watchT3Turn(
	threadId: string,
	runId: string,
	onRead?: (state: T3ThreadState) => void,
	allowWaiting = true,
	deadline = Infinity,
) {
	return new Promise<NonNullable<ReturnType<typeof t3TurnResult>>>(
		(resolve, reject) => {
			let reading = false;
			const stop = () => {
				watches.delete(read);
				if (watches.size === 0) {
					clearInterval(watchTimer);
					watchTimer = undefined;
				}
			};
			const read = () => {
				if (reading) return;
				if (Date.now() >= deadline) {
					stop();
					reject(new Error("T3 run stop could not be confirmed"));
					return;
				}
				reading = true;
				void showT3Thread(threadId)
					.then((state) => {
						onRead?.(state);
						const result = t3TurnResult(state, runId);
						if (result && (allowWaiting || result.exit !== 2)) {
							stop();
							resolve(result);
						}
					})
					.catch((error) => {
						stop();
						reject(error);
					})
					.finally(() => {
						reading = false;
					});
			};
			watches.add(read);
			watchTimer ??= setInterval(() => {
				for (const watch of watches) watch();
			}, readInterval);
			read();
		},
	);
}

export async function recoverT3Run(
	threadId: string,
	pending: ThreadHostTurnReceipt,
) {
	if (pending.runId) return pending.runId;
	const state = await showT3Thread(threadId, 12);
	const matches = state.messages.filter(
		(row) => row.role === "user" && row.text.endsWith(pending.marker),
	);
	if (matches.length !== 1 || !matches[0]?.runId)
		throw new Error("T3 delivery is unconfirmed; the brief was not sent again");
	return matches[0].runId;
}

const adapter: ThreadHostAdapter = {
	async probe() {
		const { environment, providers } = await probeT3();
		return {
			environmentId: environment.environmentId,
			capabilities: environment.capabilities.serverBrowser
				? ["browser-use"]
				: [],
			providers: providers.map((provider) => ({
				id: provider.instanceId,
				available:
					provider.enabled &&
					provider.installed &&
					provider.status === "ready" &&
					provider.auth?.status !== "unauthenticated",
				headroom: (model, now, maxAgeMs) =>
					t3Headroom(provider, model, now, maxAgeMs),
				quota(model) {
					const usage = provider.usageLimits;
					if (!usage) return undefined;
					return {
						source: "native",
						observedAt: Date.parse(usage.checkedAt),
						windows: usage.windows
							.filter(
								(window) =>
									(!window.modelIds || window.modelIds.includes(model)) &&
									(!window.providerIds ||
										window.providerIds.includes(provider.instanceId)),
							)
							.map((window) => ({
								name: window.label ?? window.name ?? "Usage",
								usedPercent: window.usedPercent,
								resetAt: Date.parse(window.resetsAt ?? ""),
							})),
					};
				},
			})),
		};
	},
	prepare: createT3LaneThread,
	start: startT3LaneThread,
	async state(threadId) {
		const { thread } = await showT3Thread(threadId, 0);
		return {
			activeRunId: thread.activeRunId,
			latestRunId: thread.latestRunId,
			idle:
				!thread.activeRunId &&
				[
					"idle",
					"completed",
					"interrupted",
					"failed",
					"cancelled",
					"rolled_back",
				].includes(thread.status),
		};
	},
	send: sendT3Turn,
	recover: recoverT3Run,
	interrupt: interruptT3Turn,
	watch(threadId, runId, onRead, stopDeadline) {
		return watchT3Turn(
			threadId,
			runId,
			onRead &&
				(({ thread }) =>
					onRead({ provider: thread.providerInstanceId, model: thread.model })),
			stopDeadline === undefined,
			stopDeadline,
		);
	},
};

export default adapter;
