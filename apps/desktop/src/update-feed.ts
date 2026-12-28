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

/** A newer published app for this Mac, found but not downloaded yet. */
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

	const name = `${nightly ? "Tedix-Nightly" : "Tedix"}-${version}-darwin-${process.arch}.zip`;
	const manifest = (await (
		await get(`${RELEASES}/releases/${version}/manifest.json`, 30_000)
	).json()) as {
		version?: unknown;
		assets?: { name?: unknown; sha256?: unknown; size?: unknown }[];
	};
	const asset = Array.isArray(manifest.assets)
		? manifest.assets.find((candidate) => candidate.name === name)
		: undefined;
	const sha256 = asset?.sha256;
	if (
		manifest.version !== version ||
		typeof sha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(sha256)
	)
		throw new Error(`Release ${version} has no valid ${name}`);
	const size = typeof asset?.size === "number" ? asset.size : 0;
	return { kind: "found", update: { version, name, sha256, size } };
}

export function fetchReleaseAsset(
	{ version, name }: FoundUpdate,
	stop: AbortSignal,
): Promise<Response> {
	return get(`${RELEASES}/releases/${version}/${name}`, 30 * 60_000, stop);
}
