import { AgentUnavailable } from "./agent-unavailable";
import localExecutorModels from "./local-executor-models.json";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { antigravityCommand } from "./antigravity-config";
import { laneChildEnv } from "./lane-child-env";
import { isRecord } from "@tedix/api-contract/utils/is-record";

/** ACP creates native conversations without sending a prompt or starting a model turn. */
export async function createAntigravityLaneThread(
	cwd: string,
	model = localExecutorModels.antigravity,
	resume?: string,
) {
	if (resume && !/^[a-zA-Z0-9_-]{1,128}$/.test(resume))
		throw new Error("Invalid Antigravity conversation id");
	const child = spawn(antigravityCommand() ?? "agy", ["acp"], {
		cwd,
		env: laneChildEnv(),
		stdio: ["pipe", "pipe", "pipe"],
	});
	const lines = createInterface({ input: child.stdout });
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-2000);
	});
	const pending = new Map<
		number,
		{
			resolve: (value: Record<string, unknown>) => void;
			reject: (error: Error) => void;
		}
	>();
	const fail = (error: Error) => {
		for (const request of pending.values()) request.reject(error);
		pending.clear();
	};
	child.on("error", fail);
	child.on("exit", () =>
		fail(
			new Error(
				/please sign in|unauthenticated|authentication required/i.test(stderr)
					? "Antigravity needs sign-in (provider.auth); open Antigravity to connect your account"
					: `Antigravity metadata process exited: ${stderr}`,
			),
		),
	);
	child.stdin.on("error", fail);
	lines.on("line", (line) => {
		try {
			const message = JSON.parse(line);
			const request = pending.get(message.id);
			if (!request) return;
			pending.delete(message.id);
			if (message.error)
				request.reject(
					new Error(
						/please sign in|unauthenticated|authentication required/i.test(
							String(message.error.message),
						)
							? "Antigravity needs sign-in (provider.auth); open Antigravity to connect your account"
							: `Antigravity: ${message.error.message}`,
					),
				);
			else if (isRecord(message.result)) request.resolve(message.result);
			else request.reject(new Error("Antigravity returned invalid metadata"));
		} catch {}
	});
	let sequence = 0;
	const call = (method: string, params: Record<string, unknown>) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const id = ++sequence;
			pending.set(id, { resolve, reject });
			child.stdin.write(
				JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
			);
		});
	const timer = setTimeout(() => {
		fail(
			new AgentUnavailable(
				"Antigravity metadata timed out; no model turn launched",
			),
		);
		child.kill();
	}, 30_000);
	try {
		const initialized = await call("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "tedix", version: "1" },
		});
		const session = await call(resume ? "session/load" : "session/new", {
			cwd,
			mcpServers: [],
			...(resume ? { sessionId: resume } : {}),
		});
		const id = resume ?? session.sessionId;
		if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
			throw new Error("Antigravity did not return a conversation id");
		const info = isRecord(initialized.agentInfo) ? initialized.agentInfo : {};
		return {
			thread: {
				id,
				cliVersion: typeof info.version === "string" ? info.version : "unknown",
			},
			model: model || localExecutorModels.antigravity,
			modelProvider: "google",
		};
	} finally {
		clearTimeout(timer);
		lines.close();
		child.kill();
	}
}
