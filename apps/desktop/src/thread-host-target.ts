import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ThreadHostDesktopConfig {
	name: string;
	file: string;
	altFiles: readonly string[];
	bundle: string;
	binary: string;
	homeFolder: string;
	homeCommands: readonly string[];
	pathCommands: readonly string[];
	downloadUrl: string;
	installerReleaseRepo?: string;
	say: string;
	signInSay: string;
}

export interface ThreadHostDesktopSpec extends ThreadHostDesktopConfig {
	folder: string;
	commands: readonly string[];
}

declare const __TEDIX_DESKTOP_THREAD_HOST_CONFIG__:
	| ThreadHostDesktopConfig
	| undefined;

function loadConfig(): ThreadHostDesktopConfig {
	if (typeof __TEDIX_DESKTOP_THREAD_HOST_CONFIG__ !== "undefined") {
		return __TEDIX_DESKTOP_THREAD_HOST_CONFIG__;
	}
	const root = join(import.meta.dirname, "integrations");
	if (existsSync(root)) {
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const candidate = join(root, entry.name, "desktop-target.ts");
			if (!existsSync(candidate)) continue;
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			const mod = require(candidate) as {
				threadHostDesktopConfig?: ThreadHostDesktopConfig;
			};
			if (mod.threadHostDesktopConfig) return mod.threadHostDesktopConfig;
		}
	}
	return {
		name: "Thread host",
		file: "ThreadHost.app",
		altFiles: [],
		bundle: "dev.tedix.thread-host",
		binary: "thread-host",
		homeFolder: ".thread-host",
		homeCommands: [],
		pathCommands: [],
		downloadUrl: "",
		say: "Open the thread host app and check that an agent is ready, then choose Check connection.",
		signInSay:
			"Open the thread host app, set up an agent, then choose Check connection.",
	};
}

export function resolveThreadHostDesktopSpec(
	home = homedir(),
): ThreadHostDesktopSpec {
	const config = loadConfig();
	return {
		...config,
		folder: join(home, config.homeFolder),
		commands: [
			...config.homeCommands.map((rel) => join(home, rel)),
			...config.pathCommands,
		],
	};
}

export const THREAD_HOST_DESKTOP_SPEC: ThreadHostDesktopSpec =
	resolveThreadHostDesktopSpec();

/** Resolve the official stable installer without asking the user to find an asset. */
export async function threadHostDownloadUrl(chip: string): Promise<string> {
	const { downloadUrl, installerReleaseRepo } = THREAD_HOST_DESKTOP_SPEC;
	if (!installerReleaseRepo || (chip !== "arm64" && chip !== "x64"))
		return downloadUrl;
	try {
		const response = await fetch(
			`https://api.github.com/repos/${installerReleaseRepo}/releases/latest`,
			{ signal: AbortSignal.timeout(5000) },
		);
		if (!response.ok) return downloadUrl;
		const release = (await response.json()) as {
			tag_name?: unknown;
			assets?: Array<{ name?: unknown }>;
		};
		const tag = release.tag_name;
		if (typeof tag !== "string" || !/^v?[0-9]+\.[0-9]+\.[0-9]+$/.test(tag))
			return downloadUrl;
		const asset = release.assets?.find(
			({ name }) =>
				typeof name === "string" &&
				/^[\w.-]+$/.test(name) &&
				name.endsWith(`-${chip}.dmg`),
		)?.name;
		if (typeof asset === "string")
			return `https://github.com/${installerReleaseRepo}/releases/download/${tag}/${asset}`;
	} catch {
		// The official release page still works if the API is unavailable.
	}
	return downloadUrl;
}
