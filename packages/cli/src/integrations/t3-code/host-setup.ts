import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { withFileLockSync } from "../../local-file-lock";

const T3_TEDIX_CONNECT_URL = "https://connect.mcp.tedix.dev/mcp";

export const THREAD_HOST_PRODUCT_NAME = "T3 Code";

export function t3DataDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return env.T3CODE_HOME || join(homedir(), ".t3");
}

export function t3SettingsFile(env: NodeJS.ProcessEnv = process.env): string {
	return join(t3DataDirectory(env), "userdata", "settings.json");
}

export function t3RuntimeFile(env: NodeJS.ProcessEnv = process.env): string {
	return join(t3DataDirectory(env), "userdata", "server-runtime.json");
}

/** Prefer T3's own launcher under ~/.t3/bin/t3, then ~/.local/bin/t3 and PATH. */
export function findT3Command(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const home = homedir();
	const candidates = [
		env.T3CODE_CLI_PATH,
		join(t3DataDirectory(env), "bin", "t3"),
		join(home, ".t3", "bin", "t3"),
		join(home, ".local", "bin", "t3"),
		"t3",
	].filter((item): item is string => Boolean(item));
	for (const command of candidates) {
		const probe = spawnSync(command, ["--version"], {
			stdio: "ignore",
			timeout: 5_000,
			env,
		});
		if (probe.status === 0) return command;
	}
	return undefined;
}

function parseJson(text: string, path: string): Record<string, unknown> {
	if (!text.trim()) return {};
	const errors: ParseError[] = [];
	const value = parse(text, errors, { allowTrailingComma: true });
	if (errors.length || !isRecord(value))
		throw new Error(`Expected a JSON object in ${path}; file was not changed`);
	return value;
}

function writeMerged(
	path: string,
	next: string,
	text: string,
): { path: string; backup?: string } {
	if (next === text) return { path };
	let backup: string | undefined;
	if (text) {
		backup = `${path}.bak-tedix-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`;
		copyFileSync(path, backup);
	}
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, next, { mode: 0o600 });
	renameSync(temporary, path);
	return { path, ...(backup ? { backup } : {}) };
}

export function mergeT3Settings(text: string, path = "settings.json"): string {
	const config = parseJson(text, path);
	const servers = config.mcpServers;
	if (servers !== undefined && !isRecord(servers))
		throw new Error(
			`Expected "mcpServers" to be an object in ${path}; file was not changed`,
		);
	const current = isRecord(servers) ? servers.tedix : undefined;
	const desired = { url: T3_TEDIX_CONNECT_URL };
	if (
		isRecord(current) &&
		current.url === T3_TEDIX_CONNECT_URL &&
		current.enabled !== false
	)
		return text.trim() ? text : `${JSON.stringify(config, null, 2)}\n`;
	const base = text.trim() ? text : "{\n}\n";
	return applyEdits(
		base,
		modify(base, ["mcpServers", "tedix"], desired, {
			formattingOptions: { insertSpaces: !base.includes("\n\t"), tabSize: 2 },
		}),
	);
}

export function t3HasTedix(env: NodeJS.ProcessEnv = process.env): {
	installed: boolean;
	enabled: boolean;
} {
	const path = t3SettingsFile(env);
	if (!existsSync(path)) return { installed: false, enabled: true };
	try {
		const config = parseJson(readFileSync(path, "utf8"), path);
		const servers = config.mcpServers;
		if (!isRecord(servers) || !isRecord(servers.tedix))
			return { installed: false, enabled: true };
		return {
			installed: servers.tedix.url === T3_TEDIX_CONNECT_URL,
			enabled: servers.tedix.enabled !== false,
		};
	} catch {
		return { installed: false, enabled: true };
	}
}

export function setupT3(env: NodeJS.ProcessEnv = process.env): {
	settingsPath: string;
	backup?: string;
} {
	const root = t3DataDirectory(env);
	const userdata = join(root, "userdata");
	mkdirSync(userdata, { recursive: true, mode: 0o700 });
	return withFileLockSync(join(root, ".tedix-setup.lock"), () => {
		const settingsPath = t3SettingsFile(env);
		const current = existsSync(settingsPath)
			? readFileSync(settingsPath, "utf8")
			: "";
		const merged = writeMerged(
			settingsPath,
			mergeT3Settings(current, settingsPath),
			current,
		);
		return {
			settingsPath,
			...(merged.backup ? { backup: merged.backup } : {}),
		};
	});
}

export function removeT3(env: NodeJS.ProcessEnv = process.env): string[] {
	const root = t3DataDirectory(env);
	if (!existsSync(root)) return [];
	return withFileLockSync(join(root, ".tedix-setup.lock"), () => {
		const settingsPath = t3SettingsFile(env);
		if (!existsSync(settingsPath)) return [];
		const current = readFileSync(settingsPath, "utf8");
		try {
			const config = parseJson(current, settingsPath);
			if (!isRecord(config.mcpServers) || !("tedix" in config.mcpServers))
				return [];
			const next = applyEdits(
				current,
				modify(current, ["mcpServers", "tedix"], undefined, {
					formattingOptions: {
						insertSpaces: !current.includes("\n\t"),
						tabSize: 2,
					},
				}),
			);
			writeMerged(settingsPath, next, current);
			return [settingsPath];
		} catch {
			return [];
		}
	});
}

export interface ThreadHostSetupStatus {
	host: "thread-host";
	name: string;
	found: boolean;
	installed: boolean;
	enabled?: boolean;
	version?: string;
	serverRunning: boolean;
	account?: "signed-in" | "signed-out" | "unknown";
	problem?: string;
}

export function t3Status(
	env: NodeJS.ProcessEnv = process.env,
): ThreadHostSetupStatus {
	const command = findT3Command(env);
	const dataDir = t3DataDirectory(env);
	const found = Boolean(command) || existsSync(dataDir);
	const { installed, enabled } = t3HasTedix(env);
	let version: string | undefined;
	if (command) {
		const out = spawnSync(command, ["--version"], {
			encoding: "utf8",
			timeout: 10_000,
			env,
		});
		const text = `${out.stdout ?? ""}`.trim();
		const match = text.match(/(\d+\.\d+\.\d+(?:-[\w.]+)?)/);
		if (match?.[1]) version = match[1];
	}
	let serverRunning = false;
	try {
		const runtime = JSON.parse(readFileSync(t3RuntimeFile(env), "utf8")) as {
			origin?: unknown;
			serverVersion?: unknown;
		};
		serverRunning = typeof runtime.origin === "string" && runtime.origin !== "";
		if (!version && typeof runtime.serverVersion === "string")
			version = runtime.serverVersion;
	} catch {
		serverRunning = false;
	}
	let account: ThreadHostSetupStatus["account"] = "unknown";
	try {
		const settingsPath = t3SettingsFile(env);
		if (existsSync(settingsPath)) {
			const parsed = parseJson(
				readFileSync(settingsPath, "utf8"),
				settingsPath,
			);
			const instances = isRecord(parsed.providerInstances)
				? Object.values(parsed.providerInstances)
				: [];
			if (instances.some((entry) => isRecord(entry) && entry.enabled !== false))
				account = "signed-in";
		}
	} catch {
		account = "unknown";
	}
	return {
		host: "thread-host",
		name: THREAD_HOST_PRODUCT_NAME,
		found,
		installed,
		enabled,
		...(version ? { version } : {}),
		serverRunning,
		account,
	};
}
