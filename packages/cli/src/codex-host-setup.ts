import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import {
	asRecord,
	profileAccount,
	profileRead,
	records,
} from "./host-profile-read";

/** Read-only app-server requests. Never answer consent, trust or approval requests. */
export async function codexSetup(
	verify: boolean,
	onAccount?: (account: string | undefined) => void,
): Promise<"trusted" | "untrusted" | "unknown" | "none"> {
	const child = spawn(
		"codex",
		[
			"app-server",
			"-c",
			'mcp_servers.tedix.url="https://connect.mcp.tedix.dev/mcp"',
		],
		{
			stdio: ["pipe", "pipe", "ignore"],
			cwd: homedir(),
			env: {
				...process.env,
				TEDIX_AGENT_SESSION: undefined,
				TEDIX_EXTERNAL_AGENT: undefined,
			},
		},
	);
	const lines = createInterface({ input: child.stdout });
	let next = 0;
	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	const fail = () => {
		for (const item of pending.values())
			item.reject(new Error("Codex did not finish the setup check."));
		pending.clear();
	};
	child.on("error", fail);
	child.on("exit", fail);
	child.stdin.on("error", fail);
	lines.on("line", (line) => {
		try {
			const event = JSON.parse(line);
			if (event.method && event.id !== undefined) {
				child.stdin.write(
					`${JSON.stringify({ id: event.id, error: { code: -32601, message: "Finish this request inside Codex." } })}\n`,
				);
				return;
			}
			const item = pending.get(event.id);
			if (!item) return;
			pending.delete(event.id);
			if (event.error)
				item.reject(
					new Error(
						"Codex could not check the connection. Try signing in to Tedix from Codex again.",
					),
				);
			else item.resolve(event.result);
		} catch {
			/* Ignore non-protocol output. */
		}
	});
	const timer = setTimeout(() => {
		fail();
		child.kill();
	}, 90_000);
	const request = (method: string, params: unknown): Promise<unknown> =>
		new Promise((resolve, reject) => {
			const id = ++next;
			pending.set(id, { resolve, reject });
			child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
		});
	try {
		await request("initialize", {
			clientInfo: { name: "tedix_setup", title: "Tedix setup", version: "1" },
			capabilities: { experimentalApi: true, explicitGatewayOauth: true },
		});
		child.stdin.write('{"method":"initialized"}\n');
		if (!verify) {
			const listed = asRecord(
				await request("hooks/list", { cwds: [homedir()] }),
			);
			const entries = records(listed?.data);
			const hooks = entries
				.flatMap((entry) => records(entry.hooks))
				.filter(
					(hook) =>
						(typeof hook.pluginId === "string" &&
							/^tedix@/.test(hook.pluginId)) ||
						(typeof hook.command === "string" &&
							/(?:^|[\s/])tedix['"]?\s+hooks\s/.test(hook.command)),
				);
			// Errors leave the hook list incomplete. Warnings (Codex clamping a
			// timeout, say) do not change whether a hook is trusted.
			if (
				entries.some(
					(entry) => Array.isArray(entry.errors) && entry.errors.length,
				)
			)
				return "unknown";
			// The published plugin ships no hooks: nothing to trust, which is
			// not the same as trusted.
			if (!hooks.length) return "none";
			return hooks.every(
				(hook) =>
					hook.enabled === true &&
					(hook.trustStatus === "trusted" || hook.trustStatus === "managed"),
			)
				? "trusted"
				: "untrusted";
		}
		const started = asRecord(
			await request("thread/start", {
				cwd: homedir(),
				ephemeral: true,
				approvalPolicy: "untrusted",
				sandbox: "read-only",
			}),
		);
		const threadId = asRecord(started?.thread)?.id;
		if (typeof threadId !== "string")
			throw new Error("Codex did not start the setup check.");
		let cursor: string | null = null;
		let server: Record<string, unknown> | undefined;
		do {
			const page = asRecord(
				await request("mcpServerStatus/list", { threadId, cursor }),
			);
			server = records(page?.data).find(
				(item) =>
					item.httpOrigin === "https://connect.mcp.tedix.dev" &&
					(item.name === "tedix" ||
						(typeof item.pluginId === "string" &&
							/^tedix@/.test(item.pluginId))) &&
					asRecord(item.tools)?.get_profile,
			);
			cursor = typeof page?.nextCursor === "string" ? page.nextCursor : null;
		} while (!server && cursor);
		if (!server)
			throw new Error(
				"Codex is not signed in to Tedix any more. Choose Sign in.",
			);
		if (!asRecord(server.tools)?.code)
			throw new Error(
				"Codex connected to Tedix but did not load the code tool. Restart Codex, then check again.",
			);
		const result = asRecord(
			await request("mcpServer/tool/call", {
				threadId,
				server: server.name,
				environmentId: server.environmentId,
				tool: "get_profile",
				arguments: {},
			}),
		);
		if (
			!result ||
			result.isError === true ||
			(!profileRead(result.structuredContent) && !profileRead(result.content))
		)
			throw new Error(
				"Tedix did not return a successful profile read inside Codex.",
			);
		onAccount?.(
			profileAccount(result.structuredContent) ??
				profileAccount(result.content),
		);
		return "unknown";
	} finally {
		clearTimeout(timer);
		lines.close();
		child.stdin.end();
		child.kill();
	}
}
