import { spawn } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { McpNativeContextSchema } from "@tedix/api-contract/schemas/mcp-native-transport";
import { cliRead, type ReadJson } from "./hooks/cli-json-read";
import { ORGANIZATION_PROBE } from "./hooks/hook-organization";
import { unwrapToolResult } from "./home-client-request";
import { hostedAgentAdapters } from "./t3";
import { AgentRuntime } from "./agent-runtime";
import { agentTraits } from "./agent-traits";
import { runSessionTurn } from "./lane-session";
import { laneChildEnv } from "./lane-child-env";
import { resumeReceipt } from "./supervise-delivery";
import { protectedResumeReason } from "./supervise-privacy";
import { configDir } from "./supervise-runtime";
import type { LeadRun } from "./supervise-lead-config";

/** Wait for process exit, not just a session-start receipt, before falling back. */
export function leadRunner(
	env: NodeJS.ProcessEnv,
	read: ReadJson = cliRead,
): LeadRun {
	return async (config, executor, prompt, onSpawn, onExit) => {
		if (protectedResumeReason(config.cwd, env)) return false;
		const launch = agentTraits(executor.executor).supervisorResume;
		if (launch?.acceptsLeadCredential === false)
			throw new Error(
				"Cloud Lead sessions cannot receive the local agent credential",
			);
		const childEnv = {
			...laneChildEnv(env),
			TEDIX_AGENT_SESSION: `${executor.executor}:${executor.session}`,
			TEDIX_EXTERNAL_AGENT: "true",
		};
		const info = unwrapToolResult(
			await read(
				[
					"--workspace",
					config.workspace,
					"--organization",
					config.organization,
					"mcp",
					"call",
					"tools/call",
					"--params",
					ORGANIZATION_PROBE,
				],
				30_000,
				undefined,
				{ env: childEnv, cwd: config.cwd },
			),
			"get_info",
		);
		const { nativeContext: context } = z
			.object({ nativeContext: McpNativeContextSchema })
			.parse(info);
		if (context.actor.authType !== "external_agent")
			throw new Error("Lead requires a verified external-agent session");
		const adapter = hostedAgentAdapters.get(executor.executor);
		if (adapter) {
			const runtime = new AgentRuntime(await adapter.load());
			const session = await runtime.attachSession(executor.session);
			const message = `Use TEDIX_AGENT_SESSION=${executor.executor}:${executor.session} and TEDIX_EXTERNAL_AGENT=1 on each Tedix command.\n\n${prompt}`;
			const result = await runSessionTurn(
				{ runtime, session },
				message,
				{},
				{ stopAfterMs: 15 * 60_000 },
			);
			onExit?.(result.exit);
			return result.exit === 0;
		}
		if (!launch) return false;
		const directory = join(configDir(env), "supervisor", "lead");
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const input = join(directory, "prompt.txt");
		const output = join(directory, `${executor.executor}.jsonl`);
		writeFileSync(input, prompt, { mode: 0o600 });
		writeFileSync(output, "", { mode: 0o600 });
		const [command, ...args] = launch.argv(
			executor.session,
			prompt,
			input,
			output,
		);
		const fds = [
			openSync(input, "r"),
			openSync(output, "w", 0o600),
			openSync(join(directory, "stderr.log"), "a", 0o600),
		];
		let child;
		try {
			child = spawn(command, args, {
				cwd: config.cwd,
				env: childEnv,
				detached: true,
				stdio: fds,
			});
		} finally {
			for (const fd of fds) closeSync(fd);
		}
		return await new Promise<boolean>((resolve) => {
			const stop = (signal: NodeJS.Signals) => {
				try {
					if (child.pid) process.kill(-child.pid, signal);
				} catch {
					/* Already exited. */
				}
			};
			let timedOut = false;
			let kill: ReturnType<typeof setTimeout> | undefined;
			const timer = setTimeout(() => {
				timedOut = true;
				stop("SIGTERM");
				kill = setTimeout(() => stop("SIGKILL"), 5000);
			}, 15 * 60_000);
			const clear = () => {
				clearTimeout(timer);
				if (kill) clearTimeout(kill);
			};
			child.once("error", () => {
				clear();
				resolve(false);
			});
			child.once("close", (code) => {
				clear();
				onExit?.(code);
				let receipt;
				try {
					const content = readFileSync(output, "utf8");
					receipt = resumeReceipt(content);
					if (
						content.split("\n").some((line) => {
							try {
								return JSON.parse(line).type === "turn.failed";
							} catch {
								return false;
							}
						})
					)
						receipt.failed = true;
				} catch {
					resolve(false);
					return;
				}
				resolve(
					!timedOut &&
						code === 0 &&
						!receipt.failed &&
						receipt.sessions.includes(executor.session) &&
						receipt.sessions.every((id) => id === executor.session),
				);
			});
			try {
				if (child.pid) onSpawn(child.pid);
			} catch {
				timedOut = true;
				stop("SIGKILL");
			}
		});
	};
}
