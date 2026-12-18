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
import {
	applyEdits,
	createScanner,
	type Edit,
	modify,
	parse,
	type ParseError,
	parseTree,
} from "jsonc-parser";
import { laneCommand } from "./lane-command";
import { withFileLockSync } from "./local-file-lock";

const ANTIGRAVITY_CONNECT_URL = "https://connect.mcp.tedix.dev/mcp";

/** Marker kept inside each hook command so removal can find only Tedix's. */
const ANTIGRAVITY_HOOK_MARKER = "# tedix-managed-antigravity-hook";

export function antigravityConfigDirectory(env = process.env) {
	return env.ANTIGRAVITY_CONFIG_DIR || join(homedir(), ".gemini", "config");
}

export function antigravityMcpFile(env = process.env) {
	return join(antigravityConfigDirectory(env), "mcp_config.json");
}

function antigravityHooksFile(env = process.env) {
	return join(antigravityConfigDirectory(env), "hooks.json");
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

/**
 * Point `mcpServers.tedix` at the connect endpoint, keeping every other
 * server and comment as written.
 */
function mergeAntigravityMcp(text: string, path = "mcp_config.json"): string {
	const config = parseJson(text, path);
	const servers = config.mcpServers;
	if (servers !== undefined && !isRecord(servers))
		throw new Error(
			`Expected "mcpServers" to be an object in ${path}; file was not changed`,
		);
	const current = isRecord(servers) ? servers.tedix : undefined;
	const desired = { serverUrl: ANTIGRAVITY_CONNECT_URL };
	if (
		isRecord(current) &&
		Object.keys(current).length === 1 &&
		current.serverUrl === ANTIGRAVITY_CONNECT_URL
	)
		return text.trim() ? text : `${JSON.stringify(config, null, "\t")}\n`;
	const base = text.trim() ? text : '{\n\t"mcpServers": {}\n}\n';
	return applyEdits(
		base,
		modify(base, ["mcpServers", "tedix"], desired, {
			formattingOptions: { insertSpaces: !base.includes("\n\t"), tabSize: 2 },
		}),
	);
}

/** Named hooks are shared by the Antigravity app, CLI and IDE. */
const ANTIGRAVITY_HOOKS = {
	SessionStart: [
		{ type: "command", command: hookCommand("session-start"), timeout: 30 },
	],
	PreInvocation: [
		{ type: "command", command: hookCommand("status"), timeout: 30 },
	],
	PreToolUse: [
		{
			matcher: ".*",
			hooks: [{ type: "command", command: hookCommand("status"), timeout: 30 }],
		},
	],
	PostToolUse: [
		{
			matcher: ".*",
			hooks: [{ type: "command", command: hookCommand("status"), timeout: 30 }],
		},
	],
	PostInvocation: [
		{ type: "command", command: hookCommand("status"), timeout: 30 },
	],
	Stop: [{ type: "command", command: hookCommand("status"), timeout: 30 }],
};
function hookCommand(hook: string): string {
	return `command -v tedix >/dev/null 2>&1 || exit 0; tedix hooks ${hook} --host antigravity || true ${ANTIGRAVITY_HOOK_MARKER}`;
}
function mergeAntigravityHooks(text: string, path = "hooks.json"): string {
	const config = parseJson(text, path);
	if (
		config.tedix !== undefined &&
		!(JSON.stringify(config.tedix) ?? "").includes(ANTIGRAVITY_HOOK_MARKER)
	)
		throw new Error(
			`A different hook named tedix exists in ${path}; file was not changed`,
		);
	const base = text.trim() ? text : "{}\n";
	return applyEdits(
		base,
		modify(base, ["tedix"], ANTIGRAVITY_HOOKS, {
			formattingOptions: { insertSpaces: !base.includes("\n\t"), tabSize: 2 },
		}),
	);
}
function pruneAntigravityHooks(text: string, path = "hooks.json"): string {
	const config = parseJson(text, path);
	if (!(JSON.stringify(config.tedix) ?? "").includes(ANTIGRAVITY_HOOK_MARKER))
		return text;
	return applyEdits(text, modify(text, ["tedix"], undefined, {}));
}

function antigravityHasTedix(env = process.env): boolean {
	const path = antigravityMcpFile(env);
	if (!existsSync(path)) return false;
	try {
		const config = parseJson(readFileSync(path, "utf8"), path);
		const servers = config.mcpServers;
		return isRecord(servers) && isRecord(servers.tedix);
	} catch {
		return false;
	}
}

/**
 * Install or refresh the Tedix MCP server and hooks in Antigravity's config.
 * The shared Tedix plugin uses hooks that Antigravity cannot load.
 */
export function setupAntigravity(env = process.env): {
	mcpPath: string;
	hooksPath?: string;
	backups: string[];
} {
	const directory = antigravityConfigDirectory(env);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	return withFileLockSync(join(directory, ".tedix-setup.lock"), () => {
		const backups: string[] = [];
		const mcpPath = antigravityMcpFile(env);
		const mcpText = existsSync(mcpPath) ? readFileSync(mcpPath, "utf8") : "";
		const mcp = writeMerged(
			mcpPath,
			mergeAntigravityMcp(mcpText, mcpPath),
			mcpText,
		);
		if (mcp.backup) backups.push(mcp.backup);
		const hooksPath = antigravityHooksFile(env);
		const hooksText = existsSync(hooksPath)
			? readFileSync(hooksPath, "utf8")
			: "";
		const hooks = writeMerged(
			hooksPath,
			mergeAntigravityHooks(hooksText, hooksPath),
			hooksText,
		);
		if (hooks.backup) backups.push(hooks.backup);
		return {
			mcpPath,
			hooksPath: hooks.path === hooksPath ? hooksPath : undefined,
			backups,
		};
	});
}

function pruneAntigravityMcp(text: string, path: string): string {
	const { mcpServers } = parseJson(text, path);
	if (!isRecord(mcpServers) || !isRecord(mcpServers.tedix)) return text;

	const properties =
		parseTree(text)
			?.children?.reverse()
			.find((property) => property.children?.[0]?.value === "mcpServers")
			?.children?.[1]?.children ?? [];
	const scanner = createScanner(text, true);
	const edits: Edit[] = [];
	let hasKeptProperty = false;
	for (const [index, property] of properties.entries()) {
		if (property.children?.[0]?.value !== "tedix") {
			hasKeptProperty = true;
			continue;
		}
		// Delete the property and its separator separately to preserve comments
		// on either side, which a nested modify() deletion can consume.
		edits.push({
			offset: property.offset,
			length: property.length,
			content: "",
		});
		// Remove the following comma for leading entries and the preceding
		// comma once a server has been kept. This also handles duplicate keys.
		const commaAfter = hasKeptProperty ? properties[index - 1]! : property;
		scanner.setPosition(commaAfter.offset + commaAfter.length);
		scanner.scan();
		const offset = scanner.getTokenOffset();
		if (text[offset] === ",") edits.push({ offset, length: 1, content: "" });
	}
	return applyEdits(text, edits);
}

/** Remove the Tedix MCP server and hooks this setup wrote. */
export function removeAntigravity(env = process.env): string[] {
	const removed: string[] = [];
	const directory = antigravityConfigDirectory(env);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	return withFileLockSync(join(directory, ".tedix-setup.lock"), () => {
		const mcpPath = antigravityMcpFile(env);
		if (existsSync(mcpPath)) {
			const text = readFileSync(mcpPath, "utf8");
			try {
				const merged = pruneAntigravityMcp(text, mcpPath);
				if (merged !== text) {
					writeMerged(mcpPath, merged, text);
					removed.push(mcpPath);
				}
			} catch {
				/* A file we cannot parse is left alone rather than corrupted. */
			}
		}
		const hooksPath = antigravityHooksFile(env);
		if (existsSync(hooksPath)) {
			const text = readFileSync(hooksPath, "utf8");
			try {
				const next = pruneAntigravityHooks(text, hooksPath);
				if (next !== text) {
					writeMerged(hooksPath, next, text);
					removed.push(hooksPath);
				}
			} catch {
				/* Same: unparseable files stay untouched. */
			}
		}
		return removed;
	});
}

export interface AntigravityStatus {
	host: "antigravity";
	found: boolean;
	/** Antigravity's MCP config names Tedix. */
	installed: boolean;
	version?: string;
	problem?: string;
}

// Null caches a miss for this process.
let resolvedCommand: string | null | undefined;

/** Prefer an app-bundled CLI, then PATH and the standalone installer location. */
export function antigravityCommand(): string | undefined {
	if (resolvedCommand === undefined)
		resolvedCommand =
			Bun.which("/Applications/Antigravity.app/Contents/Resources/bin/agy") ??
			Bun.which(
				join(
					homedir(),
					"Applications/Antigravity.app/Contents/Resources/bin/agy",
				),
			) ??
			Bun.which("agy") ??
			Bun.which(join(homedir(), ".local/bin/agy"));
	return resolvedCommand ?? undefined;
}

export async function antigravityStatus(
	env = process.env,
): Promise<AntigravityStatus> {
	const command = antigravityCommand();
	const status: AntigravityStatus = {
		host: "antigravity",
		found: Boolean(command) || existsSync(antigravityConfigDirectory(env)),
		installed: false,
	};
	try {
		status.installed = antigravityHasTedix(env);
	} catch (error) {
		status.problem = error instanceof Error ? error.message : String(error);
	}
	if (command) {
		const version = await laneCommand(command, ["--version"], {
			timeout: 20_000,
		});
		const text = `${version.stdout}${version.stderr}`.trim();
		if (text) status.version = text.split(/\s+/)[0];
	}
	return status;
}
