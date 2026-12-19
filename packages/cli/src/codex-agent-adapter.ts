import { randomUUID } from "node:crypto";
import { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AgentAdapter, AgentOpenSession } from "./agent-adapter";
import { agentProcess } from "./agent-process";
import { AgentUnavailable } from "./agent-unavailable";
import { codexSession, type CodexSessionOptions } from "./codex-agent-session";
import { codexAppServer } from "./codex-lane-thread";
import { UUID } from "./hooks/hook-identifiers";
import { agentExecutionSettings } from "./lane-execution-settings";

export interface CodexAdapterOptions extends CodexSessionOptions {
	executable?: string;
	env?: NodeJS.ProcessEnv;
	onPrepared?: (metadata: {
		thread: { id: string; cliVersion: string; path: string };
		model: string;
		modelProvider: string;
	}) => void;
	onStderr?: (chunk: Buffer) => void;
	/** A request without a reply in this time is unavailable, not failed. */
	requestTimeoutMs?: number;
}

/**
 * One app-server per session. Sandbox, approval and environment are process
 * flags, so a shared server per runner would mix one Attempt's permissions
 * into another's threads.
 */
export function codexAdapter(options: CodexAdapterOptions = {}): AgentAdapter {
	const executable = options.executable ?? "codex";
	const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
	const env = { ...process.env, ...options.env };
	// A setup whose reply was late stays claimable by the retry with the same setupId.
	const setups = new Map<string, ReturnType<typeof prepare>>();

	async function prepare(open: AgentOpenSession) {
		const settings = executionSettings(
			"codex",
			agentExecutionSettings(open.settings),
		);
		const server = codexAppServer(
			executable,
			open.cwd,
			options.env ?? {},
			settings,
			requestTimeoutMs,
		);
		server.child.stderr.resume();
		try {
			await server.initialize(Math.max(requestTimeoutMs, 120_000));
			const resume = open.resume?.sessionId;
			const result = await server.call(
				resume ? "thread/resume" : "thread/start",
				{
					cwd: open.cwd,
					approvalPolicy: settings.permission!.approval,
					sandbox: settings.permission!.sandbox,
					config: { model_reasoning_effort: settings.effort },
					...(open.model && { model: open.model }),
					...(resume
						? { threadId: resume, excludeTurns: true }
						: { ephemeral: false }),
				},
				Math.max(requestTimeoutMs, 120_000),
			);
			const threadId =
				isRecord(result) && isRecord(result.thread) ? result.thread.id : "";
			if (
				typeof threadId !== "string" ||
				!threadId ||
				(resume && threadId !== resume)
			)
				throw new Error("Codex did not return the requested persistent thread");
			return { server, threadId, result };
		} catch (error) {
			server.close();
			throw error;
		}
	}

	return {
		capabilities: () => ({
			resume: "native",
			interrupt: true,
			steering: true,
			longLivedProcess: true,
			pushesStatus: true,
			terminalStatusQuality: "strong",
			approvals: true,
		}),
		async probe() {
			const version = await agentProcess(executable, ["--version"], {
				env,
				timeoutMs: requestTimeoutMs,
			});
			if (version.error?.code === "ENOENT")
				return { installed: false, signedIn: null, models: null, quota: null };
			if (version.error) throw version.error;
			const login = await agentProcess(executable, ["login", "status"], {
				env,
				timeoutMs: requestTimeoutMs,
			});
			return {
				installed: version.status === 0,
				signedIn: login.error ? null : login.status === 0,
				models: null,
				quota: null,
			};
		},
		async openSession(open) {
			// A damaged resume record must never fall through to thread/start.
			if (open.resume && !open.resume.sessionId)
				throw new Error("Cannot resume Codex without its original thread ID");
			const key = open.resume?.sessionId ?? open.setupId ?? randomUUID();
			let setup = setups.get(key);
			if (!setup) {
				setup = prepare(open);
				setups.set(key, setup);
				const claimable = setup;
				claimable.then(
					({ server }) => {
						// Nobody came back for it: do not leave an idle app-server behind.
						setTimeout(() => {
							if (setups.get(key) !== claimable) return;
							setups.delete(key);
							server.close();
						}, 120_000).unref();
					},
					() => {
						if (setups.get(key) === claimable) setups.delete(key);
					},
				);
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			const { server, threadId, result } = await Promise.race([
				setup,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new AgentUnavailable("Codex setup timed out")),
						requestTimeoutMs,
					);
				}),
			]).finally(() => clearTimeout(timer));
			setups.delete(key);
			if (options.onPrepared) {
				const thread =
					isRecord(result) && isRecord(result.thread) ? result.thread : {};
				if (
					!UUID.test(threadId) ||
					typeof thread.path !== "string" ||
					!thread.path ||
					typeof thread.cliVersion !== "string" ||
					!thread.cliVersion ||
					!isRecord(result) ||
					typeof result.model !== "string" ||
					!result.model ||
					typeof result.modelProvider !== "string" ||
					!result.modelProvider
				) {
					server.close();
					throw new Error(
						"Codex did not return a persistent native thread and model tuple",
					);
				}
				options.onPrepared({
					thread: {
						id: threadId,
						path: thread.path,
						cliVersion: thread.cliVersion,
					},
					model: result.model,
					modelProvider: result.modelProvider,
				});
			}
			server.child.stderr.on("data", (chunk: Buffer) =>
				options.onStderr?.(chunk),
			);
			return codexSession(server, threadId, open, options);
		},
	};
}
