import { CLI_VERSION } from "./shared";
import { loadLatest, loadManifest } from "./update-fetch";
import {
	installVersion,
	releaseAsset,
	requireMutableStandalone,
	targetPath,
} from "./update-install";
import { compareVersions } from "./update-versions";

export interface UpdateCommandOptions {
	check: boolean;
	force: boolean;
	json: boolean;
	version?: string;
}

/**
 * A running `<binary> --version` probe. The default adapter is a real child
 * process; tests substitute in-memory probes so termination is exercised
 * without real processes or wall-clock waits.
 */
export interface VersionProbe {
	exited: Promise<number | null>;
	kill(): void;
	stderr: ReadableStream<Uint8Array>;
	stdout: ReadableStream<Uint8Array>;
}

export interface UpdateRuntime {
	baseUrl?: string;
	configDir?: string;
	fetch?: typeof fetch;
	installPath?: string;
	now?: () => number;
	spawnVersionProbe?: (path: string) => VersionProbe;
	standalone?: boolean;
	/**
	 * Called with the installed path after the binary was replaced. Reloads the
	 * background service when it runs that file and returns one sentence on
	 * how it went, or undefined when there was nothing to reload.
	 */
	reloadService?: (
		target: string,
		upgrade?: boolean,
	) => Promise<string | undefined>;
	// Runtime adapters can use shorter deadlines; these are not CLI options.
	downloadIdleTimeoutMs?: number;
	downloadTimeoutMs?: number;
	versionTimeoutMs?: number;
	/** Backoff between the 3 attempts at a transient failure (default 500 then 1500 ms). */
	retryDelaysMs?: number[];
}

export async function runUpdateCommand(
	options: UpdateCommandOptions,
	runtime: UpdateRuntime = {},
): Promise<number> {
	if (options.check && options.force) {
		throw new Error("--force applies only when installing an update");
	}
	if (!options.check) requireMutableStandalone(runtime);
	if (!options.json) {
		console.error(`Current version: ${CLI_VERSION}`);
		console.error(
			options.version
				? `Checking release ${options.version}…`
				: "Checking for updates to latest version…",
		);
	}
	const resolved = options.version
		? undefined
		: await loadLatest(runtime, options.check);
	const latest = resolved?.latest;
	const version = options.version ?? latest?.version;
	if (!version) throw new Error("No Tedix CLI release version was resolved");
	const manifest = resolved?.manifest ?? (await loadManifest(version, runtime));
	if (latest && manifest.sourceSha !== latest.sourceSha) {
		throw new Error(
			"Latest release metadata and manifest source SHA do not match",
		);
	}
	releaseAsset(manifest);
	const comparison = compareVersions(CLI_VERSION, version);
	if (options.check) {
		const result = {
			ahead: comparison > 0,
			available: true,
			current: CLI_VERSION,
			explicit: options.version !== undefined,
			target: version,
			updateAvailable: comparison < 0,
		};
		console.log(
			options.json
				? JSON.stringify(result)
				: comparison < 0
					? `Tedix ${version} is available. Run \`tedix update${options.version ? ` ${version}` : ""}\` to install it.`
					: comparison > 0
						? `Tedix CLI ${CLI_VERSION} is newer than ${version}`
						: `Tedix is up to date (version ${CLI_VERSION}).`,
		);
		return 0;
	}
	if (!options.force && comparison === 0) {
		const result = {
			changed: false,
			current: CLI_VERSION,
			target: version,
		};
		console.log(
			options.json
				? JSON.stringify(result)
				: `Tedix is up to date (version ${CLI_VERSION}).`,
		);
		return 0;
	}
	if (!options.force && comparison > 0 && options.version === undefined) {
		const result = {
			changed: false,
			current: CLI_VERSION,
			staleLatest: true,
			target: version,
		};
		console.log(
			options.json
				? JSON.stringify(result)
				: `Tedix CLI ${CLI_VERSION} is newer than the published latest alias (${version}); no change made`,
		);
		return 0;
	}
	if (!options.force && comparison > 0) {
		throw new Error(
			`Refusing to downgrade Tedix CLI from ${CLI_VERSION} to ${version} without --force`,
		);
	}
	if (!options.json) {
		console.error(
			comparison === 0
				? `\nReinstalling Tedix ${version} via standalone download…\n`
				: `\nUpdating Tedix from ${CLI_VERSION} to ${version} via standalone download…\n`,
		);
	}
	const installed = await installVersion(manifest, runtime, !options.json);
	const service = await runtime.reloadService?.(
		targetPath(runtime),
		comparison < 0,
	);
	const result = { ...installed, ...(service ? { service } : {}) };
	console.log(
		options.json
			? JSON.stringify(result)
			: `\nSuccessfully ${comparison === 0 ? `reinstalled Tedix ${version}` : `updated Tedix from ${CLI_VERSION} to ${version}`}!\n${service ? `${service}\n` : ""}Restart any running Tedix sessions to use the new version.`,
	);
	return 0;
}
