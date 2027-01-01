import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

declare const __TEDIX_CLI_VERSION__: string | undefined;

/** True only for the self-contained binary produced by build:standalone. */
export const IS_STANDALONE_BUILD = typeof __TEDIX_CLI_VERSION__ !== "undefined";

/** CLI version, injected into standalone builds or read from package.json in source. */
export const CLI_VERSION = ((): string => {
	if (typeof __TEDIX_CLI_VERSION__ !== "undefined") {
		return __TEDIX_CLI_VERSION__;
	}
	try {
		return JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		).version as string;
	} catch {
		return "0.0.0";
	}
})();

/** The marker the Tedix desktop app writes beside each copy of the CLI it ships. */
export const APP_MANAGED_MARKER = "managed-by-tedix-app";

/**
 * True when this binary is the copy the Tedix desktop app ships and links
 * from `~/.local/bin/tedix`. The app replaces it with its own updates.
 */
export function managedByDesktopApp(execPath = process.execPath): boolean {
	try {
		return existsSync(
			join(dirname(realpathSync(execPath)), APP_MANAGED_MARKER),
		);
	} catch {
		return false;
	}
}

/** This CLI as an executable plus leading arguments (source checkouts run through Bun). */
export function selfCommand(): [string, string[]] {
	// The app's copy lives in a folder named for its version; the link stays
	// the same across app updates, so services must start the link.
	if (IS_STANDALONE_BUILD && managedByDesktopApp())
		return [join(homedir(), ".local", "bin", "tedix"), []];
	if (IS_STANDALONE_BUILD) return [process.execPath, []];
	return [
		process.execPath,
		[fileURLToPath(new URL("./index.ts", import.meta.url))],
	];
}

/** One chat per folder, among your own chats in Tedix OS. */
export function defaultConversationId(): string {
	const cwd = process
		.cwd()
		.replace(/[^a-zA-Z0-9_.:-]+/g, "-")
		.slice(-96);
	return `cli:${cwd || "main"}`;
}

export function firstWord(text: string): [string, string] {
	const trimmed = text.trim();
	const [first = "", ...rest] = trimmed.split(/\s+/);
	return [first, rest.join(" ").trim()];
}

export function looksLikeUuid(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
		value,
	);
}

/**
 * Race a promise against a timeout that rejects with `label`. Swallows a late
 * rejection from the loser so it never surfaces as an unhandled rejection.
 */
export function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	label: string,
	onTimeout?: () => void,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			try {
				onTimeout?.();
			} finally {
				reject(new Error(label));
			}
		}, ms);
	});
	promise.catch(() => {});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
