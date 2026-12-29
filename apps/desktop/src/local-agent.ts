import { LOCAL_DEMO_TOKEN } from "@tedix/auth/local-demo";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { harnessTarget } from "./harness-target";
import { localAddress } from "./local-ports";
import { run } from "./shell";

const serverName = "tedix-on-this-mac";
const gatewayUrl = () => `${localAddress("mcp")}/mcp`;
const headers = {
	Authorization: `Bearer ${LOCAL_DEMO_TOKEN}`,
	"X-Tedix-Host": "tedix-unified.localhost",
};

export type LocalClaudeConnection =
	| "absent"
	| "configured"
	| "conflict"
	| "unreadable";

export async function localClaudeConnection(
	directory?: string,
): Promise<LocalClaudeConnection> {
	const saved = await savedConnection(directory);
	return saved === "moved" ? "absent" : saved;
}

/** `moved`: saved when the workspace listened on another port. */
async function savedConnection(
	directory = process.env.CLAUDE_CONFIG_DIR || homedir(),
): Promise<LocalClaudeConnection | "moved"> {
	try {
		const config: unknown = JSON.parse(
			await readFile(join(directory, ".claude.json"), "utf8"),
		);
		if (!isRecord(config)) return "unreadable";
		const servers = config.mcpServers;
		if (servers === undefined) return "absent";
		if (!isRecord(servers)) return "unreadable";
		if (!Object.hasOwn(servers, serverName)) return "absent";
		const server = servers[serverName];
		if (!isRecord(server) || !isRecord(server.headers)) return "conflict";
		const savedHeaders = server.headers;
		return server.type === "http" &&
			typeof server.url === "string" &&
			/^http:\/\/localhost:\d+\/mcp$/.test(server.url) &&
			Object.keys(savedHeaders).length === Object.keys(headers).length &&
			Object.entries(headers).every(
				([key, value]) => savedHeaders[key] === value,
			)
			? server.url === gatewayUrl()
				? "configured"
				: "moved"
			: "conflict";
	} catch (error) {
		return isRecord(error) && error.code === "ENOENT" ? "absent" : "unreadable";
	}
}

export async function prepareLocalAgentGateway(): Promise<void> {
	// A fresh sample has files before it has a provisioned tool catalog.
	// Use the same local-owner bootstrap as the workspace launcher.
	const response = await fetch(
		`${localAddress("api")}/rpc/organizations/getMyOrganization`,
		{
			method: "POST",
			headers: {
				Authorization: headers.Authorization,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ json: {} }),
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		},
	);
	await response.body?.cancel();
	if (!response.ok)
		throw new Error("The local workspace could not prepare its agent tools.");

	const probe = await fetch(gatewayUrl(), {
		method: "POST",
		headers: {
			...headers,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "tedix-desktop", version: "1" },
			},
		}),
		redirect: "error",
		signal: AbortSignal.timeout(15_000),
	});
	if (!probe.ok) {
		await probe.body?.cancel();
		throw new Error("The local workspace did not accept the agent connection.");
	}
	await probe.body?.cancel();
}

export async function configureLocalClaude(connect: boolean): Promise<void> {
	const { command } = harnessTarget("claude");
	if (!command) throw new Error("Claude Code was not found on this Mac.");
	const current = await savedConnection();
	const expected = connect ? "configured" : "absent";
	if (current === expected) return;
	if (current === "unreadable" || current === "conflict")
		throw new Error(
			"Check the existing tedix-on-this-mac entry in Claude Code’s user config.",
		);

	const remove = ["mcp", "remove", "--scope", "user", serverName];
	// Let Claude Code update its own file, using only the user-scoped local alias.
	const args = connect
		? [
				"mcp",
				"add",
				"--scope",
				"user",
				"--transport",
				"http",
				serverName,
				gatewayUrl(),
				...Object.entries(headers).flatMap(([key, value]) => [
					"--header",
					`${key}: ${value}`,
				]),
			]
		: remove;
	const options = { cwd: homedir(), timeoutMs: 15_000 };
	if (connect && current === "moved") await run(command, remove, options);
	const result = await run(command, args, options);
	if (!result.ok || (await localClaudeConnection()) !== expected)
		throw new Error(
			connect
				? "Claude Code could not save the local connection."
				: "Claude Code could not remove the local connection.",
		);
}
