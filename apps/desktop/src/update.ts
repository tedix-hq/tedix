import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	createReadStream,
	createWriteStream,
	existsSync,
	mkdtempSync,
	renameSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { app, net } from "electron";
import { log } from "./log";
import { isNewer, isNewerNightly, nightlyVersionPattern } from "./version";
import { desktopChannel, desktopName } from "./channel";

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

export type UpdateResult =
	| { kind: "found"; update: FoundUpdate }
	| { kind: "current" }
	| { kind: "unavailable"; reason: string };

/** How far the download is, for the downloading window. */
export interface DownloadProgress {
	version: string;
	received: number;
	total: number;
}

/** A downloaded, checked and unpacked newer app, waiting for a restart. */
let ready: { version: string; sha256: string; bundle: string } | undefined;
let downloading:
	| {
			progress: DownloadProgress;
			stop: AbortController;
			done: Promise<void>;
	  }
	| undefined;

/** The folder `Tedix.app` that this program runs from. */
function installedBundle(): string {
	return resolve(app.getPath("exe"), "../../..");
}

/** A Mac can open the download before the person has copied the app. */
export function installAdvice(): string | undefined {
	if (process.platform !== "darwin" || !app.isPackaged) return;
	const bundle = installedBundle();
	if (/^\/Volumes\/Tedix[^/]* Installer(?: \d+)?\//.test(bundle))
		return "Quit Tedix, drag it from the installer to Applications, then open it from Applications so updates can work.";
	if (bundle.includes("/AppTranslocation/"))
		return "To get updates, quit Tedix, move the app to Applications in Finder, then open it there.";
}

/** Why this copy cannot replace itself, or nothing when it can. */
function cannotUpdate(): string | undefined {
	if (process.platform !== "darwin")
		return "Updates are only available on macOS for now.";
	if (desktopChannel === "local")
		return "Rebuild this copy from source to update it.";
	if (!app.isPackaged)
		return "This copy runs from source. Update it with git instead.";
	const advice = installAdvice();
	if (advice) return advice;
	const bundle = installedBundle();
	try {
		if (!bundle.endsWith(".app")) throw new Error("Not an app folder");
		accessSync(bundle, constants.W_OK);
		accessSync(dirname(bundle), constants.W_OK);
	} catch {
		return `Tedix cannot replace itself in ${dirname(bundle)}. Move Tedix to your Applications folder and open it from there.`;
	}
	return undefined;
}

async function get(
	url: string,
	timeoutMs: number,
	stop?: AbortSignal,
): Promise<Response> {
	const timeout = AbortSignal.timeout(timeoutMs);
	// The app's pages load through this same network code, so a check works
	// whenever they do: after sleep, on a VPN or behind a proxy.
	const response = await net.fetch(url, {
		redirect: "error",
		cache: "no-store",
		signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
	});
	if (!response.ok || !response.body)
		throw new Error(`${url} answered ${response.status}`);
	return response;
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

/** A hung ditto must not hold the update at 99% or the restart forever. */
const DITTO_TIMEOUT_MS = 5 * 60_000;

function ditto(
	args: string[],
	options: { signal?: AbortSignal } = {},
): Promise<void> {
	return new Promise<void>((done, failed) =>
		execFile(
			"/usr/bin/ditto",
			args,
			{ timeout: DITTO_TIMEOUT_MS, ...options },
			(error) => (error ? failed(error) : done()),
		),
	);
}

async function fetchApp(
	update: FoundUpdate,
	progress: DownloadProgress,
	stop: AbortSignal,
	changed: () => void,
): Promise<void> {
	const { version, name, sha256, size } = update;
	const folder = mkdtempSync(join(app.getPath("temp"), "tedix-update-"));
	try {
		const zip = join(folder, name);
		const download = await get(
			`${RELEASES}/releases/${version}/${name}`,
			30 * 60_000,
			stop,
		);
		const length = Number(download.headers.get("content-length"));
		if (size <= 0 && length > 0) progress.total = length;
		let shown = 0;
		await pipeline(
			Readable.fromWeb(download.body as never),
			async function* (chunks: AsyncIterable<Buffer>) {
				for await (const chunk of chunks) {
					progress.received += chunk.length;
					if (size > 0 && progress.received > size)
						throw new Error("The download exceeds its release manifest size");
					// About ten times a second is enough for a progress bar.
					if (Date.now() - shown > 100) {
						shown = Date.now();
						changed();
					}
					yield chunk;
				}
			},
			createWriteStream(zip),
			{ signal: stop },
		);
		if (size > 0 && progress.received !== size)
			throw new Error("The download is smaller than its release manifest size");
		changed();
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(zip, { signal: stop }))
			hash.update(chunk);
		if (hash.digest("hex") !== sha256)
			throw new Error("The download did not match its checksum");
		await ditto(["-x", "-k", zip, folder], { signal: stop });
		rmSync(zip);
		const bundle = join(folder, `${desktopName}.app`);
		if (!existsSync(join(bundle, "Contents", "Info.plist")))
			throw new Error(`The download holds no ${desktopName}.app`);
		ready = { version, sha256, bundle };
		log(`update: ${version} is downloaded, checked and ready`);
	} catch (error) {
		rmSync(folder, { recursive: true, force: true });
		throw error;
	}
}

/**
 * Downloads, checks and unpacks a found app. One download runs at a time;
 * asking again while it runs joins it. `changed` is called as it moves.
 */
export function downloadUpdate(
	update: FoundUpdate,
	changed: () => void,
): Promise<void> {
	if (ready?.version === update.version && ready.sha256 === update.sha256)
		return Promise.resolve();
	if (downloading) return downloading.done;
	const progress = {
		version: update.version,
		received: 0,
		total: update.size,
	};
	const stop = new AbortController();
	log(`update: downloading ${update.version}`);
	const done = fetchApp(update, progress, stop.signal, changed).finally(() => {
		downloading = undefined;
		changed();
	});
	downloading = { progress, stop, done };
	changed();
	return done;
}

/** How far the running download is, as a whole percent; nothing when none runs. */
export function downloadPercent(): number | undefined {
	if (!downloading) return undefined;
	const { received, total } = downloading.progress;
	return total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0;
}

/** A successful check can withdraw or replace a staged release. */
export function discardOutdatedUpdate(found: FoundUpdate | undefined): void {
	if (
		!ready ||
		(found?.version === ready.version && found.sha256 === ready.sha256)
	)
		return;
	const { bundle } = ready;
	ready = undefined;
	const folder = dirname(bundle);
	const stagedInTemp = basename(folder).startsWith("tedix-update-");
	try {
		rmSync(stagedInTemp ? folder : bundle, { recursive: true, force: true });
	} catch (error) {
		log(`update: could not remove old staging files (${String(error)})`);
	}
}

/** The version waiting for a restart, if any. */
export function readyVersion(): string | undefined {
	return ready?.version;
}

// Keep a unique backup beside the staged app. If even restoring fails,
// leave that backup intact for recovery, including on the next update.
const SWAP = `
while kill -0 "$1" 2>/dev/null; do sleep 0.1; done
if backup=$(mktemp -d "$3.previous.XXXXXX"); then
  old="$backup/$(basename "$2")"
  if mv "$2" "$old"; then
    if mv "$3" "$2"; then
      rm -rf "$old"
    else
      mv "$old" "$2" || exit 1
    fi
  fi
  rmdir "$backup"
fi
if [ "$4" = restart ]; then open "$2"; fi
`;

/**
 * Puts the ready app next to the installed one, then quits so a small
 * script can swap them and open the new one. The copy happens while this
 * app still shows its window; a copy that fails leaves the app running.
 * With `reopen` false the app is already quitting: the swap runs once it
 * has exited and opens nothing.
 */
export async function restartToUpdate(reopen = true): Promise<void> {
	if (!ready) return;
	const installed = installedBundle();
	const next = join(dirname(installed), `.${basename(installed)}.update`);
	if (ready.bundle !== next) {
		rmSync(next, { recursive: true, force: true });
		const started = Date.now();
		try {
			renameSync(ready.bundle, next);
		} catch {
			await ditto([ready.bundle, next]);
		}
		rmSync(dirname(ready.bundle), { recursive: true, force: true });
		ready = { ...ready, bundle: next };
		log(`update: ${ready.version} placed in ${Date.now() - started} ms`);
	}
	log(
		`update: ${reopen ? "restarting into" : "installing on quit"} ${ready.version}`,
	);
	spawn(
		"/bin/sh",
		[
			"-c",
			SWAP,
			"sh",
			String(process.pid),
			installed,
			next,
			reopen ? "restart" : "quit",
		],
		{
			detached: true,
			stdio: "ignore",
		},
	).unref();
	if (reopen) app.quit();
}
