import { computer } from "./computer";
import { spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { harnessTarget } from "./harness-target";
import { personEnv, run, toolPath } from "./shell";

export type AccountHost = "codex" | "claude";
export interface PluginAccount {
	email: string;
	key: string;
}
const emailPattern = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const begin = "<!-- Tedix Desktop account preference -->";
const end = "<!-- End Tedix Desktop account preference -->";

function instructions(host: AccountHost) {
	return host === "claude"
		? join(
				process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
				"CLAUDE.md",
			)
		: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "AGENTS.md");
}

export function preferredAccount(host: AccountHost): string | undefined {
	const file = instructions(host);
	if (!existsSync(file)) return;
	const content = readFileSync(file, "utf8");
	const section = content.split(begin)[1]?.split(end)[0];
	return section?.match(/^Use the Tedix account (\S+) unless/m)?.[1];
}

export function saveAccount(host: AccountHost, account: PluginAccount) {
	if (!emailPattern.test(account.email))
		throw new Error("The plugin returned an invalid email.");
	const file = instructions(host);
	const stat = existsSync(file) ? lstatSync(file) : undefined;
	if (stat && !stat.isFile())
		throw new Error("The host instructions must be a regular file.");
	const previous = stat ? readFileSync(file, "utf8") : "";
	const route =
		host === "codex"
			? "Select the matching link from the current Tedix plugin schema."
			: `Use the Tedix tools on the MCP connection with profile tool ${account.key}.`;
	const block = [
		begin,
		`## Tedix plugin account on this ${computer}`,
		"",
		`Use the Tedix account ${account.email} unless the user explicitly selects another account.`,
		route,
		"If the account is missing or ambiguous, ask before using another connection.",
		end,
	].join("\n");
	const start = previous.indexOf(begin),
		stop = previous.indexOf(end);
	let next: string;
	if (start === -1 && stop === -1) {
		next = previous + (previous ? "\n\n" : "") + block + "\n";
	} else {
		if (
			start < 0 ||
			stop < start ||
			previous.lastIndexOf(begin) !== start ||
			previous.lastIndexOf(end) !== stop
		)
			throw new Error(
				"The Tedix account section is incomplete. Check your host instructions.",
			);
		next = previous.slice(0, start) + block + previous.slice(stop + end.length);
	}
	mkdirSync(dirname(file), { recursive: true });
	const temp = file + "." + randomUUID();
	try {
		writeFileSync(temp, next, { flag: "wx", mode: stat?.mode ?? 0o600 });
		if ((existsSync(file) ? readFileSync(file, "utf8") : "") !== previous)
			throw new Error("Host instructions changed. Choose the account again.");
		renameSync(temp, file);
	} finally {
		rmSync(temp, { force: true });
	}
}

function profile(result: {
	isError?: boolean;
	structuredContent?: { email?: string };
	content?: { type: string; text?: string }[];
}) {
	if (result.isError) throw new Error("The Tedix profile call failed.");
	let email = result.structuredContent?.email;
	for (const item of result.content ?? []) {
		if (email || item.type !== "text" || !item.text) continue;
		try {
			email = JSON.parse(item.text).email;
		} catch {
			/* Other content is not a profile. */
		}
	}
	if (typeof email !== "string" || !emailPattern.test(email))
		throw new Error("The plugin did not return a profile email.");
	return email;
}

// Read the shared plugin itself. The standalone Tedix MCP server has a separate login.
export async function codexPluginAccounts(
	command: string,
	selection?: PluginAccount | "preferred",
): Promise<PluginAccount[]> {
	const child = spawn(command, ["app-server"], {
		cwd: homedir(),
		env: { ...personEnv(), PATH: toolPath() },
		stdio: ["pipe", "pipe", "ignore"],
	});
	const lines = createInterface({ input: child.stdout });
	const iterator = lines[Symbol.asyncIterator]();
	let id = 0;
	child.on("error", () => lines.close());
	child.stdin.on("error", () => lines.close());
	const timer = setTimeout(() => child.kill(), 60000);
	async function request<T>(method: string, params: unknown): Promise<T> {
		const target = ++id;
		child.stdin.write(JSON.stringify({ id: target, method, params }) + "\n");
		for (;;) {
			const line = await iterator.next();
			if (line.done) throw new Error("Codex did not finish the account check.");
			let reply: { id?: number; method?: string; error?: unknown; result: T };
			try {
				reply = JSON.parse(line.value);
			} catch {
				continue;
			}
			if (!reply || typeof reply !== "object") continue;
			if (reply.method && reply.id != null)
				throw new Error("Finish the requested authorization inside Codex.");
			if (reply.id !== target) continue;
			if (reply.error)
				throw new Error("Codex could not complete the plugin request.");
			return reply.result;
		}
	}
	try {
		await request("initialize", {
			clientInfo: { name: "tedix_setup", version: "1" },
			capabilities: { experimentalApi: true },
		});
		child.stdin.write('{"method":"initialized"}\n');
		const { thread } = await request<{ thread: { id: string } }>(
			"thread/start",
			{
				ephemeral: true,
				cwd: homedir(),
				sandbox: "read-only",
				approvalPolicy: "untrusted",
			},
		);
		let cursor: string | null = null;
		do {
			type Server = {
				name: string;
				environmentId?: string;
				tools: Record<
					string,
					{
						inputSchema?: {
							properties?: { link_id?: { description?: string } };
						};
					}
				>;
			};
			const page: { data?: Server[]; nextCursor?: string } | null | undefined =
				await request("mcpServerStatus/list", { threadId: thread.id, cursor });
			const servers = Array.isArray(page?.data) ? page.data : [];
			const server = servers.find(
				(s) => s.name === "codex_apps" && s.tools["tedix.get_profile"],
			);
			if (server) {
				const spec =
					server.tools["tedix.get_profile"]?.inputSchema?.properties?.link_id
						?.description;
				const json = spec?.match(/(?:^|\n)(\[[\s\S]*\])\s*$/)?.[1];
				if (!json)
					throw new Error(
						"Codex did not expose selectable Tedix plugin accounts.",
					);
				const rows: unknown = JSON.parse(json);
				if (!Array.isArray(rows))
					throw new Error("Codex returned an unreadable account list.");
				const accounts: PluginAccount[] = rows
					.filter(
						(r) =>
							r &&
							typeof r.link_id === "string" &&
							typeof r.profile_email === "string" &&
							emailPattern.test(r.profile_email),
					)
					.map((r) => ({ email: r.profile_email, key: r.link_id }));
				if (!selection) return accounts;
				const preferred =
					selection === "preferred" ? preferredAccount("codex") : undefined;
				const selected =
					selection === "preferred"
						? accounts.find((a) => a.email === preferred)
						: selection;
				if (!selected)
					throw new Error(
						"Tedix plugin found. Choose a Tedix account to check it.",
					);
				if (
					!accounts.some(
						(a) => a.key === selected.key && a.email === selected.email,
					) ||
					accounts.filter((a) => a.email === selected.email).length !== 1
				)
					throw new Error(
						"The selected account changed or is ambiguous. Reopen the picker.",
					);
				const result = await request<Parameters<typeof profile>[0]>(
					"mcpServer/tool/call",
					{
						threadId: thread.id,
						server: server.name,
						environmentId: server.environmentId,
						tool: "tedix.get_profile",
						arguments: { link_id: selected.key },
					},
				);
				const email = profile(result);
				if (email.toLowerCase() !== selected.email.toLowerCase())
					throw new Error(
						"The Tedix plugin returned a different account. Choose your account again.",
					);
				return [{ email, key: selected.key }];
			}
			cursor = page?.nextCursor ?? null;
		} while (cursor);
		throw new Error("Connect the Tedix plugin in Codex first.");
	} finally {
		clearTimeout(timer);
		lines.close();
		child.stdin.end();
		child.kill();
	}
}

async function claudeProfile(
	command: string,
	key: string,
): Promise<PluginAccount> {
	const result = await run(
		command,
		[
			"-p",
			`Call ${key} once with {} and stop. Only read the Tedix profile.`,
			"--tools",
			"",
			"--allowedTools",
			key,
			"--permission-mode",
			"dontAsk",
			"--output-format",
			"stream-json",
			"--verbose",
			"--max-turns",
			"2",
			"--no-session-persistence",
		],
		{ cwd: homedir(), timeoutMs: 120000 },
	);
	const calls = new Set<string>();
	for (const line of result.output.split(/\r?\n/)) {
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		for (const block of event?.message?.content ?? []) {
			if (
				event.type === "assistant" &&
				block.type === "tool_use" &&
				block.name === key &&
				typeof block.id === "string"
			)
				calls.add(block.id);
			if (
				event.type === "user" &&
				block.type === "tool_result" &&
				calls.has(block.tool_use_id) &&
				!block.is_error
			) {
				const content =
					typeof block.content === "string"
						? [{ type: "text", text: block.content }]
						: block.content;
				return { key, email: profile({ content }) };
			}
		}
	}
	throw new Error(
		"Claude Code did not return a Tedix tool result for this connection.",
	);
}

export async function pluginAccounts(
	host: AccountHost,
	selected?: PluginAccount,
) {
	const command = harnessTarget(host).command;
	if (!command) throw new Error("Open the desktop host once and try again.");
	if (host === "codex") return codexPluginAccounts(command, selected);
	const listed = await run(command, ["mcp", "list"], {
		cwd: homedir(),
		timeoutMs: 30000,
	});
	if (!listed.ok)
		throw new Error("Claude Code could not list its MCP connections.");
	const keys = Array.from(
		listed.output.matchAll(
			/^([^\r\n]+?): https:\/\/connect\.mcp\.tedix\.dev\/mcp\/? \(HTTP\) - ✔ Connected\s*$/gm,
		),
		(m) => "mcp__" + m[1]!.replace(/[^\w-]/g, "_") + "__get_profile",
	);
	if (selected && !keys.includes(selected.key))
		throw new Error("The selected Claude connection is no longer available.");
	return Promise.all(
		(selected ? [selected.key] : keys).map((key) =>
			claudeProfile(command, key),
		),
	);
}
