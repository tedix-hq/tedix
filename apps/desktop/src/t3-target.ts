import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RunEventSource } from "./run-events";

export interface T3DesktopConfig {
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
	runEvents?: RunEventSource;
}

export interface T3DesktopSpec extends T3DesktopConfig {
	folder: string;
	commands: readonly string[];
}

declare const __TEDIX_DESKTOP_T3_CONFIG__: T3DesktopConfig | undefined;

function loadConfig(): T3DesktopConfig {
	if (typeof __TEDIX_DESKTOP_T3_CONFIG__ !== "undefined") {
		return __TEDIX_DESKTOP_T3_CONFIG__;
	}
	const root = join(import.meta.dirname, "integrations");
	if (existsSync(root)) {
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const candidate = join(root, entry.name, "desktop-target.ts");
			if (!existsSync(candidate)) continue;
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			const mod = require(candidate) as {
				t3DesktopConfig?: T3DesktopConfig;
			};
			if (mod.t3DesktopConfig) return mod.t3DesktopConfig;
		}
	}
	return {
		name: "T3",
		file: "T3 Code.app",
		altFiles: [],
		bundle: "com.t3tools.t3code",
		binary: "t3",
		homeFolder: ".t3",
		homeCommands: [],
		pathCommands: [],
		downloadUrl: "",
		say: "Open the T3 app and check that an agent is ready, then choose Check connection.",
		signInSay:
			"Open the T3 app, set up an agent, then choose Check connection.",
	};
}

export function resolveT3DesktopSpec(home = homedir()): T3DesktopSpec {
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

export const T3_DESKTOP_SPEC: T3DesktopSpec = resolveT3DesktopSpec();

/** Resolve the official stable installer without asking the user to find an asset. */
export async function t3DownloadUrl(chip: string): Promise<string> {
	const { downloadUrl, installerReleaseRepo } = T3_DESKTOP_SPEC;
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
