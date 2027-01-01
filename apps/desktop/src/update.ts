import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { app } from "electron";
import { desktopName } from "./channel";
import { log } from "./log";
import { fetchReleaseAsset, type FoundUpdate } from "./update-feed";
import {
	freeBytes,
	isDiskFull,
	problemOf,
	type UpdateProblem,
	unpackedBytes,
	withProblem,
} from "./update-problem";
import { installedBundle } from "./update-install-location";

/** How far the download is, for the downloading window. */
export interface DownloadProgress {
	version: string;
	received: number;
	total: number;
	/** Downloaded and checked; it gets ready for the restart. */
	preparing?: boolean;
}

/** Makes the unpacked app's first start quick. It must not throw. */
export type PrepareUpdate = (
	bundle: string,
	version: string,
	stop: AbortSignal,
) => Promise<void>;

/** A downloaded, checked and unpacked newer app, waiting for a restart. */
let ready: { version: string; sha256: string; bundle: string } | undefined;
let downloading:
	| {
			progress: DownloadProgress;
			done: Promise<void>;
	  }
	| undefined;

/** A hung ditto must not hold the update at 99% or the restart forever. */
const DITTO_TIMEOUT_MS = 5 * 60_000;
const DOWNLOAD_IDLE_MS = 60_000;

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

/**
 * macOS checks a new app when it first runs, about ten seconds on a small Mac.
 * Running its program as plain Node, without opening the app, does that before
 * the restart. A failure only leaves the check to the restart.
 */
function runAppOnce(bundle: string, signal: AbortSignal): Promise<void> {
	return new Promise((done) =>
		execFile(
			join(bundle, "Contents", "MacOS", desktopName),
			["-e", "0"],
			{
				env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
				timeout: 60_000,
				signal,
			},
			() => done(),
		),
	);
}

/**
 * A checked download that could not be unpacked for lack of space waits
 * here, so trying again does not download it again.
 */
function keptFolder(): string {
	return join(app.getPath("temp"), `${desktopName}-kept-update`);
}

async function checksum(file: string, signal: AbortSignal): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file, { signal }))
		hash.update(chunk);
	return hash.digest("hex");
}

/** Moves the kept download of this release to `zip`, if it still checks out. */
async function takeKept(
	sha256: string,
	zip: string,
	signal: AbortSignal,
): Promise<boolean> {
	const kept = join(keptFolder(), `${sha256}.zip`);
	const found = existsSync(kept);
	if (found) renameSync(kept, zip);
	// Anything else in there belongs to a release that is no longer wanted.
	rmSync(keptFolder(), { recursive: true, force: true });
	if (!found) return false;
	if ((await checksum(zip, signal)) === sha256) return true;
	rmSync(zip);
	return false;
}

/** Refuses to start when the disk cannot hold `needed` more bytes. */
function needSpace(needed: number): void {
	const free = freeBytes(app.getPath("temp"));
	if (free === undefined || free >= needed) return;
	throw withProblem(
		new Error(`Not enough disk space: ${needed} bytes needed, ${free} free`),
		{ kind: "space", missing: needed - free },
	);
}

async function fetchApp(
	update: FoundUpdate,
	progress: DownloadProgress,
	stop: AbortController,
	changed: () => void,
	prepare?: PrepareUpdate,
): Promise<void> {
	const { version, name, sha256, size } = update;
	const folder = mkdtempSync(join(app.getPath("temp"), "tedix-update-"));
	const { signal } = stop;
	const zip = join(folder, name);
	const unpacked = unpackedBytes(installedBundle());
	/** What a failure from here on means, unless the disk is full. */
	let failing: UpdateProblem["kind"] = "other";
	/** The download matches its checksum. */
	let checked = false;
	try {
		checked = await takeKept(sha256, zip, signal);
		needSpace(unpacked + (checked ? 0 : size));
		if (checked) progress.received = progress.total;
		else {
			failing = "connection";
			const download = await fetchReleaseAsset(update, signal);
			const length = Number(download.headers.get("content-length"));
			if (size <= 0 && length > 0) progress.total = length;
			let shown = 0;
			const idle = setTimeout(() => {
				stop.abort(new Error("No update data arrived for one minute."));
			}, DOWNLOAD_IDLE_MS).unref();
			try {
				await pipeline(
					Readable.fromWeb(download.body as never),
					async function* (chunks: AsyncIterable<Buffer>) {
						for await (const chunk of chunks) {
							if (chunk.length > 0) idle.refresh();
							progress.received += chunk.length;
							if (size > 0 && progress.received > size)
								throw withProblem(
									new Error("The download exceeds its release manifest size"),
									{ kind: "damaged" },
								);
							// About ten times a second is enough for a progress bar.
							if (Date.now() - shown > 100) {
								shown = Date.now();
								changed();
							}
							yield chunk;
						}
					},
					createWriteStream(zip),
					{ signal },
				);
			} finally {
				clearTimeout(idle);
			}
			failing = "damaged";
			if (size > 0 && progress.received !== size)
				throw new Error(
					"The download is smaller than its release manifest size",
				);
			changed();
			if ((await checksum(zip, signal)) !== sha256)
				throw new Error("The download did not match its checksum");
			checked = true;
		}
		failing = "damaged";
		await ditto(["-x", "-k", zip, folder], { signal });
		rmSync(zip);
		const bundle = join(folder, `${desktopName}.app`);
		if (!existsSync(join(bundle, "Contents", "Info.plist")))
			throw new Error(`The download holds no ${desktopName}.app`);
		failing = "other";
		progress.preparing = true;
		changed();
		await runAppOnce(bundle, signal);
		await prepare?.(bundle, version, signal);
		ready = { version, sha256, bundle };
		log(`update: ${version} is downloaded, checked and ready`);
	} catch (thrown) {
		const error: unknown = signal.reason ?? thrown;
		let problem = problemOf(error);
		const full = problem?.kind === "space" || isDiskFull(error);
		if (full && checked && existsSync(zip)) {
			mkdirSync(keptFolder(), { recursive: true });
			renameSync(zip, join(keptFolder(), `${sha256}.zip`));
		}
		// This also removes whatever a failed unpack left behind.
		rmSync(folder, { recursive: true, force: true });
		if (!problem) {
			// A server that answered, or a local file error, is not the connection.
			const local =
				failing === "connection" &&
				(/ answered \d+$/.test((error as Error)?.message) ||
					Boolean((error as NodeJS.ErrnoException)?.syscall));
			// A hung ditto says nothing about the file.
			const hung = Boolean((error as { killed?: boolean })?.killed);
			problem = { kind: local || hung ? "other" : failing };
			if (full) {
				const free = freeBytes(app.getPath("temp"));
				const needed = unpacked + (checked ? 0 : size);
				problem = {
					kind: "space",
					...(free !== undefined && free < needed
						? { missing: needed - free }
						: {}),
				};
			}
		}
		throw withProblem(error, problem);
	}
}

/**
 * Downloads, checks and unpacks a found app. One download runs at a time;
 * asking again while it runs joins it. `changed` is called as it moves.
 */
export function downloadUpdate(
	update: FoundUpdate,
	changed: () => void,
	prepare?: PrepareUpdate,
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
	const done = fetchApp(update, progress, stop, changed, prepare).finally(
		() => {
			downloading = undefined;
			changed();
		},
	);
	downloading = { progress, done };
	changed();
	return done;
}

/** How far the running download is, as a whole percent; nothing when none runs. */
export function downloadPercent(): number | undefined {
	if (!downloading) return undefined;
	const { received, total } = downloading.progress;
	return total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0;
}

/** Whether a downloaded update still gets ready for its restart. */
export function preparingUpdate(): boolean {
	return Boolean(downloading?.progress.preparing);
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
			try {
				await ditto([ready.bundle, next]);
			} catch (error) {
				rmSync(next, { recursive: true, force: true });
				throw isDiskFull(error) ? withProblem(error, { kind: "space" }) : error;
			}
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
