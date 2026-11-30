import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { personEnv, toolPath } from "./shell";
import type { Connection } from "./tool-connection";

function readCodex<T>(
	command: string,
	method: string,
	params: object,
	timeoutMs: number,
): Promise<T | undefined> {
	return new Promise((resolve) => {
		const child = spawn(command, ["app-server"], {
			cwd: homedir(),
			env: { ...personEnv(), PATH: toolPath() },
			stdio: ["pipe", "pipe", "ignore"],
		});
		const lines = createInterface({ input: child.stdout });
		let finished = false;
		const finish = (result?: T) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			resolve(result);
			lines.close();
			child.kill();
		};
		const send = (message: object) =>
			child.stdin.write(JSON.stringify(message) + "\n");
		const timer = setTimeout(finish, timeoutMs);
		child.on("error", () => finish());
		child.on("close", () => finish());
		child.stdin.on("error", () => finish());
		lines.on("line", (line) => {
			let reply: {
				id?: number;
				error?: unknown;
				result?: T;
			};
			try {
				reply = JSON.parse(line);
			} catch {
				return;
			}
			if (!reply || typeof reply !== "object") return;
			if (reply.id === 1) {
				if (reply.error) return finish();
				send({ method: "initialized" });
				send({ id: 2, method, params });
			} else if (reply.id === 2) {
				finish(reply.error ? undefined : reply.result);
			}
		});
		send({
			id: 1,
			method: "initialize",
			params: {
				clientInfo: { name: "tedix_setup", version: "1" },
				capabilities: { experimentalApi: true, explicitGatewayOauth: true },
			},
		});
	});
}

export async function codexAccount(
	command: string,
	desktop: boolean,
): Promise<Connection> {
	const result = await readCodex<{ account?: { type?: string } | null }>(
		command,
		"account/read",
		{ refreshToken: false },
		10_000,
	);
	const account = result?.account;
	if (account === null) return "signed-out";
	if (account?.type === "chatgpt") return "signed-in";
	if (account?.type === "apiKey") return desktop ? "signed-out" : "signed-in";
	return "unknown";
}

export async function codexConnection(command: string): Promise<Connection> {
	const result = await readCodex<{
		data?: {
			name?: string;
			httpOrigin?: string;
			authStatus?: string;
			tools?: { code?: unknown };
		}[];
	}>(
		command,
		"mcpServerStatus/list",
		{ detail: "toolsAndAuthOnly", serverName: "tedix" },
		45_000,
	);
	const server = result?.data?.find(
		(entry) =>
			entry.name === "tedix" &&
			entry.httpOrigin === "https://connect.mcp.tedix.dev",
	);
	if (server?.authStatus === "notLoggedIn") return "signed-out";
	return server?.tools?.code &&
		(server.authStatus === "oAuth" || server.authStatus === "bearerToken")
		? "signed-in"
		: "unknown";
}
