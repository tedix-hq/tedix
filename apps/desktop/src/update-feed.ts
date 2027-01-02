import { app, net } from "electron";
import { desktopChannel } from "./channel";
import { cannotUpdate, downloadsByHand } from "./update-install-location";
import { isNewer, isNewerNightly, nightlyVersionPattern } from "./version";

/**
 * The app's own updater, used instead of the one built into Electron.
 * Everything comes from this one https address, laid out like the CLI's
 * releases; see the README for the files a release must publish.
 */
const nightly = desktopChannel === "nightly";
const RELEASES = nightly
	? "https://downloads.tedix.dev/desktop/nightly"
	: "https://downloads.tedix.dev/desktop";

const prefix = nightly ? "Tedix-Nightly" : "Tedix";

/** A file from a particular Desktop release. */
export interface FoundUpdate {
	version: string;
	name: string;
	sha256: string;
	/** Expected download size from the manifest, or zero when absent. */
	size: number;
}

type UpdateResult =
	| { kind: "found"; update: FoundUpdate }
	/** A newer app this copy cannot install: the person downloads it. */
	| { kind: "download"; version: string }
	| { kind: "current" }
	| { kind: "unavailable"; reason: string };

async function get(
	url: string,
	timeoutMs: number,
	stop?: AbortSignal,
): Promise<Response> {
	const timeout = AbortSignal.timeout(timeoutMs);
	// Electron can leave net.fetch pending even after the signal aborts.
	// Bound the wait for headers independently of the body progress timer.
	const headers = new AbortController();
	const timer = setTimeout(
		() => headers.abort(new Error("The update server did not respond.")),
		Math.min(timeoutMs, 60_000),
	);
	const signal = AbortSignal.any([
		timeout,
		headers.signal,
		...(stop ? [stop] : []),
	]);
	let rejectAbort: () => void = () => {};
	try {
		const aborted = new Promise<never>((_, reject) => {
			rejectAbort = () => reject(signal.reason);
			signal.addEventListener("abort", rejectAbort, { once: true });
		});
		signal.throwIfAborted();
		const response = await Promise.race([
			net.fetch(url, { redirect: "error", cache: "no-store", signal }),
			aborted,
		]);
		if (!response.ok || !response.body)
			throw new Error(`${url} answered ${response.status}`);
		return response;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", rejectAbort);
	}
}

/** Reads which app is published. Downloads nothing. */
export async function findUpdate(): Promise<UpdateResult> {
	const reason = cannotUpdate();
	if (reason) return { kind: "unavailable", reason };

	const latest = (await (
		await get(`${RELEASES}/latest.json`, 30_000)
	).json()) as {
		version?: unknown;
	};
	const version = latest.version;
	if (
		typeof version !== "string" ||
		!(nightly ? nightlyVersionPattern : /^\d+\.\d+\.\d+$/).test(version)
	)
		throw new Error("The release list is not valid");
	if (!(nightly ? isNewerNightly : isNewer)(version, app.getVersion()))
		return { kind: "current" };
	if (downloadsByHand) return { kind: "download", version };

	const update = await releaseAsset(
		version,
		`${prefix}-${version}-darwin-${process.arch}.zip`,
	);
	if (!update)
		return {
			kind: "unavailable",
			reason:
				nightly && process.arch === "x64"
					? "Tedix Nightly is now built for Macs with Apple silicon only. Install the regular Tedix app on this Mac."
					: "This update isn’t available for this Mac. Try again later.",
		};
	return { kind: "found", update };
}

/** The workspace has to match the running app, even when a newer release exists. */
export async function findWorkspace(stop: AbortSignal) {
	const version = app.getVersion();
	const name = `${prefix}-${version}-local-workspace-darwin-${process.arch}.tar.gz`;
	const asset = await releaseAsset(version, name, stop);
	if (asset && !asset.size)
		throw new Error(`Release ${version} has no size for ${name}`);
	return asset;
}

async function releaseAsset(
	version: string,
	name: string,
	stop?: AbortSignal,
): Promise<FoundUpdate | undefined> {
	const manifest = (await (
		await get(`${RELEASES}/releases/${version}/manifest.json`, 30_000, stop)
	).json()) as {
		version?: unknown;
		assets?: { name?: unknown; sha256?: unknown; size?: unknown }[];
	};
	if (manifest.version !== version || !Array.isArray(manifest.assets))
		throw new Error(`Release ${version} has an invalid manifest`);
	const asset = manifest.assets.find((candidate) => candidate.name === name);
	if (!asset) return;
	const { sha256, size = 0 } = asset;
	if (
		typeof sha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(sha256) ||
		typeof size !== "number" ||
		!Number.isSafeInteger(size) ||
		(asset.size !== undefined && size <= 0)
	)
		throw new Error(`Release ${version} has no valid ${name}`);
	return { version, name, sha256, size };
}

export function fetchReleaseAsset(
	{ version, name }: FoundUpdate,
	stop: AbortSignal,
): Promise<Response> {
	return get(`${RELEASES}/releases/${version}/${name}`, 30 * 60_000, stop);
}
