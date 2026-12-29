import { computer } from "./computer";
import { createHash } from "node:crypto";
import {
	existsSync,
	linkSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, net, Notification } from "electron";
import { isolatedDesktop } from "./channel";
import {
	addPathLine,
	bundled,
	install,
	kept,
	link,
	linkExists,
	linkToApp,
	linkedToApp,
	other,
	staged,
	versionOf,
} from "./cli-install";
import { log } from "./log";
import { canNotify } from "./mac-notifications";
import {
	RESUME_WORK_STEP,
	runnersRunning,
	supervisorWatchesUpdates,
} from "./runner-state";
import { restartRunners } from "./runners";
import { configDir, run } from "./shell";
import { runsRunners } from "./platform";
import { newerTool } from "./version";

/** Where published command-line tools come from; nothing else is accepted. */
const DOWNLOADS = "https://downloads.tedix.dev";

export interface CliState {
	/**
	 * `included`: `~/.local/bin/tedix` is the app's copy. `separate`: another
	 * install is there and the app has a copy it could link instead.
	 * `own`: this app has no copy inside (run from source). `missing`: no tool.
	 */
	kind: "included" | "separate" | "own" | "missing";
	version: string;
	/** A separate install is kept and can be put back. */
	canRestore: boolean;
	problem?: string;
	/** A newer version the person can choose to update to. */
	offer?: string;
	/** The version of the kept copy the person can go back to. */
	other?: string;
	/** How the last update or go back ended, and when. */
	update?: {
		ok: boolean;
		text: string;
		at: number;
		/** After a restart the person chose, the service or every runner stayed down. */
		down?: boolean;
	};
	/** What the app is doing to the command-line tool right now. */
	updating?: string;
	/** macOS has not allowed a folder; information only. */
	access?: string;
}
let insideVersion: Promise<string> | undefined;
let firstInstall: Promise<void> | undefined;
/** The newest published version the app has seen; it only reads the release list. */
let published = "";
/** Whether the last look at the release list worked; until then "newest" is unknown. */
let lookedUp = false;
const CHECK_FAILED =
	"Could not check for a newer command-line tool. Try again later.";
let lastUpdate: CliState["update"];
let updating: string | undefined;
let updateRun: Promise<void> | undefined;
/** When the runners were last restarted from this app. */
let reloadedAt = 0;

/** What the main window's update button needs to follow a change it started. */
export function cliProgress() {
	return { updating, last: lastUpdate, reloadedAt };
}

/**
 * The note the update button leaves before it restarts the app: "the person
 * clicked, so put the newest command-line tool in place after this restart".
 * It is good for five minutes and for one start.
 */
const CLICK_WAIT_MS = 5 * 60_000;
const clickFile = () =>
	join(app.getPath("userData"), "update-after-restart.json");
export function noteUpdateClick(page?: string, dark?: boolean): void {
	writeFileSync(
		clickFile(),
		JSON.stringify({
			until: Date.now() + CLICK_WAIT_MS,
			from: app.getVersion(),
			page,
			dark,
		}),
	);
}
/**
 * What the start that follows the click needs: the old version, the page to
 * reopen, and whether that page was dark, so the restart looks the same.
 */
export interface UpdateClick {
	from?: string;
	page?: string;
	dark: boolean;
}
/**
 * The note, when this start follows that click. It is deleted before it is
 * read into anything, so no later start can use it again.
 */
export function takeUpdateClick(): UpdateClick | undefined {
	let note: { until?: unknown; from?: unknown; page?: unknown; dark?: unknown };
	try {
		note = JSON.parse(readFileSync(clickFile(), "utf8"));
	} catch {
		return undefined;
	} finally {
		rmSync(clickFile(), { force: true });
	}
	const left = typeof note.until === "number" ? note.until - Date.now() : 0;
	if (left <= 0 || left > CLICK_WAIT_MS) return undefined;
	return {
		from: typeof note.from === "string" ? note.from : undefined,
		page: typeof note.page === "string" ? note.page : undefined,
		dark: note.dark === true,
	};
}

/** The newer of the copy inside the app and the published one, when newer than `have`. */
async function offered(have: string): Promise<string | undefined> {
	const source = bundled();
	insideVersion ??= source ? versionOf(source) : Promise.resolve("");
	return newerTool(have, await insideVersion, published);
}

/**
 * What this Mac's runners wrote since the last reload about a folder
 * macOS does not let it read. Information for the person, never a failure.
 */
function accessNote(): string | undefined {
	if (!reloadedAt) return;
	const from = Math.floor(reloadedAt / 1000) * 1000;
	let line: string | undefined;
	try {
		line = readFileSync(join(configDir(), "supervisor.log"), "utf8")
			.slice(-400_000)
			.split("\n")
			.findLast(
				(entry) =>
					entry.includes("could not read") &&
					Date.parse(entry.slice(0, 20)) >= from,
			);
	} catch {
		/* No log yet. */
	}
	if (!line) return;
	const path = /could not read (\/[^\s;]+)/.exec(line)?.[1] ?? "";
	const home = `${homedir()}/`;
	const folder = path.startsWith(home)
		? `your ${path.slice(home.length).split("/")[0]} folder`
		: path || "a folder";
	return `Some earlier sessions could not be reopened because macOS does not let Tedix read ${folder}. Keep checkouts outside Documents, Desktop and Downloads.`;
}

/**
 * Run at start and on every refresh: reads which command-line tool is in
 * use. It copies the one inside the app only when the app has no copy yet,
 * and links it only when nothing else is installed. It never replaces a copy
 * and never touches this Mac's runners.
 */
export async function readCli(): Promise<CliState> {
	const source = bundled();
	if (isolatedDesktop)
		return {
			kind: source ? "own" : "missing",
			version: source ? await versionOf(source) : "",
			canRestore: false,
		};
	const canRestore = existsSync(kept);
	if (!source) {
		const version = linkExists() ? await versionOf(link) : "";
		return { kind: version ? "own" : "missing", version, canRestore: false };
	}
	try {
		if (!existsSync(staged()) && !updateRun) {
			// Setup and the main window can both refresh during the first launch.
			firstInstall ??= (async () => {
				const want = await versionOf(source);
				if (!want)
					throw new Error(
						"The command-line tool inside the app did not start.",
					);
				await install(readFileSync(source), want);
				log(`cli: copied version ${want} from the app`);
			})().finally(() => {
				firstInstall = undefined;
			});
			await firstInstall;
		}
		if (!linkExists()) {
			linkToApp();
			addPathLine();
			log("cli: linked ~/.local/bin/tedix to the app's copy");
		}
		const version = await versionOf(staged());
		const state = {
			canRestore,
			offer: await offered(version),
			other: existsSync(other()) ? await versionOf(other()) : undefined,
			update: lastUpdate,
			updating,
			access: accessNote(),
		};
		return linkedToApp()
			? { kind: "included", version, ...state }
			: { kind: "separate", version: await versionOf(link), ...state };
	} catch (error) {
		const problem = error instanceof Error ? error.message : String(error);
		log(`cli: ${problem}`);
		return { kind: "missing", version: "", canRestore, problem };
	}
}

/** This Mac's runners run as the app's own child process (`src/runners.ts`). */
export async function supervisorLoaded(): Promise<boolean> {
	return runnersRunning();
}

/**
 * Stops this Mac's runners and starts them again with the command-line tool
 * in use now. Only ever called after a click.
 */
export async function restartSupervisor() {
	reloadedAt = Date.now();
	const result = await restartRunners();
	// The person's own restart worked: the runners are not down any more.
	if (result.ok && lastUpdate?.down) lastUpdate = undefined;
	return result;
}

/** How many of the switched-on apps are ready. */
async function runnersUp(): Promise<
	{ running: number; enabled: number } | undefined
> {
	try {
		const report = JSON.parse(
			(await run(link, ["supervise", "runners"], { timeoutMs: 30_000 })).output,
		) as { runners?: { running?: boolean; enabled?: boolean }[] };
		const enabled = (report.runners ?? []).filter(
			(runner) => runner.enabled !== false,
		);
		return {
			running: enabled.filter((runner) => runner.running === true).length,
			enabled: enabled.length,
		};
	} catch {
		return undefined;
	}
}

/**
 * Reloads this Mac's runners after the person chose a change, when it
 * is installed, and waits up to three minutes for the switched-on runners.
 * The runners are down only when the service is not running afterwards or
 * no runner came up; that is shown in red and as one notification.
 */
async function reload(
	say: (line: string) => void,
): Promise<{ down?: string; runners: string }> {
	if (!lastUpdate?.down && !(await supervisorLoaded())) return { runners: "" };
	say(`Reconnecting apps on this ${computer}…`);
	const restart = await restartSupervisor();
	let now: Awaited<ReturnType<typeof runnersUp>>;
	for (let waited = 0; restart.ok && waited < 180; waited += 5) {
		await new Promise((resolve) => setTimeout(resolve, 5000));
		now = await runnersUp();
		say(
			`Connecting apps on this ${computer}… ${now?.running ?? 0} of ${now?.enabled ?? 0} ready`,
		);
		if (now && now.running >= now.enabled) break;
	}
	const why =
		!restart.ok || !(await supervisorLoaded())
			? `To try again, ${RESUME_WORK_STEP}.`
			: !now || (now.enabled > 0 && now.running === 0)
				? `Nothing started within three minutes. Choose Check this ${computer} in the Tedix menu to see what to fix.`
				: "";
	if (!why)
		return {
			runners: ` ${now?.running} of ${now?.enabled} apps are ready.`,
		};
	const down = `Apps on this ${computer} couldn’t reconnect. ${why}`;
	lastUpdate = { ok: false, down: true, text: down, at: Date.now() };
	log(`cli: ${down}`);
	if (canNotify())
		new Notification({
			title: `Tedix couldn’t resume work on this ${computer}`,
			body: down,
		}).show();
	return { down, runners: "" };
}

/**
 * "Let the app manage it": keeps the separate install as
 * `tedix.before-app`, links the app's copy and restarts the background
 * service. A copy that does not start puts the separate install back at
 * once; after the restart, going back is the person's choice.
 */
export async function manageCli(say: (line: string) => void): Promise<string> {
	if (!existsSync(staged())) throw new Error("The app has no copy to use.");
	if (linkedToApp()) return "The app already manages it.";
	rmSync(kept, { force: true });
	renameSync(link, kept);
	try {
		linkToApp();
		if (!(await versionOf(link)))
			throw new Error("The app's copy did not start from ~/.local/bin.");
	} catch (error) {
		rmSync(link, { force: true });
		renameSync(kept, link);
		throw error;
	}
	addPathLine();
	log("cli: the app now manages ~/.local/bin/tedix; separate install kept");
	const { down, runners } = await reload(say);
	if (down) throw new Error(down);
	return `The app's copy is in use.${runners}`;
}

/** "Use the separate install again": the exact reverse of `manageCli`. */
export async function restoreCli(say: (line: string) => void): Promise<string> {
	if (!existsSync(kept)) throw new Error("No separate install was kept.");
	if (!linkedToApp())
		throw new Error("~/.local/bin/tedix is not the app's copy any more.");
	renameSync(kept, link);
	log("cli: separate install put back");
	const { down, runners } = await reload(say);
	if (down) throw new Error(down);
	return `The separate install is in use again.${runners}`;
}

async function download(path: string, timeoutMs: number): Promise<Response> {
	const response = await net.fetch(`${DOWNLOADS}/${path}`, {
		redirect: "error",
		cache: "no-store",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok)
		throw new Error(`${DOWNLOADS}/${path} answered ${response.status}`);
	return response;
}

async function downloadBytes(
	path: string,
	timeoutMs: number,
	maxBytes: number,
): Promise<Buffer> {
	const response = await download(path, timeoutMs);
	const reader = response.body?.getReader();
	if (!reader) return Buffer.alloc(0);

	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks, total);
			total += value.byteLength;
			if (total > maxBytes) {
				// Cancellation must not delay or replace the size error.
				void reader.cancel().catch(() => {});
				throw new Error(
					`The download for ${path} exceeds the ${maxBytes}-byte size limit`,
				);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
}

/** The published tool for this computer, refused unless it matches that release's SHA256SUMS. */
export async function fetchRelease(version: string): Promise<Buffer> {
	const asset = `tedix-${version}-${process.platform === "linux" ? "linux" : "darwin"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
	const sums = new TextDecoder().decode(
		await downloadBytes(`releases/${version}/SHA256SUMS`, 30_000, 64 * 1024),
	);
	const expected = sums
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.filter(([, name]) => name === asset || name === `*${asset}`);
	const sha256 = expected[0]?.[0] ?? "";
	if (expected.length !== 1 || !/^[0-9a-f]{64}$/.test(sha256))
		throw new Error(`Release ${version} lists no single checksum for ${asset}`);
	const bytes = await downloadBytes(
		`releases/${version}/${asset}`,
		10 * 60_000,
		300 * 1024 * 1024,
	);
	if (createHash("sha256").update(bytes).digest("hex") !== sha256)
		throw new Error("The download did not match its checksum");
	return bytes;
}

let changed: () => void = () => {};
/** Sets what is called whenever there is something new to show about the tool. */
export function onCliChange(listener: () => void): void {
	changed = listener;
}

/** Runs one change the person chose at a time and shows how it ended. */
function track(
	work: (say: (line: string) => void) => Promise<string>,
): Promise<void> {
	updateRun ??= work((line) => {
		updating = line;
		log(`cli: ${line}`);
		changed();
	})
		.then((text) => {
			// A reload that left the runners down has already said so.
			if (!lastUpdate?.down) lastUpdate = { ok: true, text, at: Date.now() };
		})
		.catch((error) => {
			const reason = error instanceof Error ? error.message : String(error);
			lastUpdate = {
				ok: false,
				text: `The command-line tool was not changed: ${reason}`,
				at: Date.now(),
			};
		})
		.finally(() => {
			if (lastUpdate) log(`cli: ${lastUpdate.text}`);
			updating = undefined;
			updateRun = undefined;
			changed();
		});
	return updateRun;
}

/** Return a lookup error separately from the install history used by Go back. */
export async function lookForCliUpdate(): Promise<string | undefined> {
	if (isolatedDesktop || !runsRunners || !linkedToApp()) return;
	try {
		const latest = (await (await download("latest.json", 30_000)).json()) as {
			version?: unknown;
		};
		if (
			typeof latest.version !== "string" ||
			!/^\d+\.\d+\.\d+$/.test(latest.version)
		)
			throw new Error("The release list is not valid");
		published = latest.version;
		lookedUp = true;
	} catch (error) {
		lookedUp = false;
		log(`cli: update check failed (${String(error)})`);
		return CHECK_FAILED;
	}
}

/**
 * The update button, after the person's click: puts the newer
 * of the copy inside the app and the published one in place, keeps the one
 * in use as `tedix.other-app`, and restarts this Mac's runners.
 *
 * `idle` is for the update without a click, while no task runs here: it is
 * asked again after the download, and running runners are not restarted.
 */
export function updateCli(idle?: () => Promise<boolean>): Promise<void> {
	return track(async (say) => {
		if (!linkedToApp())
			throw new Error("Tedix no longer manages the command-line tool in use.");
		const have = await versionOf(staged());
		if (!have)
			throw new Error(
				"Could not read the installed command-line tool version.",
			);
		const version = await offered(have);
		if (!version) {
			if (!lookedUp) throw new Error(CHECK_FAILED);
			return `Version ${have} is the newest command-line tool.`;
		}
		const source = bundled();
		let bytes: Buffer;
		if (source && (await insideVersion) === version)
			bytes = readFileSync(source);
		else {
			say(`Downloading command-line tool ${version}…`);
			bytes = await fetchRelease(version);
		}
		if (!linkedToApp())
			throw new Error("Tedix no longer manages the command-line tool in use.");
		if (idle && !(await idle()))
			return `Version ${version} is ready to install.`;
		say(`Putting version ${version} in place…`);
		await install(bytes, version);
		if (linkedToApp() && supervisorWatchesUpdates())
			return `Updated to ${version}. You can switch back to ${have}. Tedix will reconnect your apps after current tasks finish.`;
		if (idle) return `Updated to ${version}; version ${have} is kept.`;
		const { runners } = linkedToApp() ? await reload(say) : { runners: "" };
		return `Updated to ${version}; version ${have} is kept.${runners}`;
	});
}

/**
 * "Go back to version Y", after the person's click: swaps the copy in use
 * with the kept one and restarts this Mac's runners.
 */
export function goBackCli(): Promise<void> {
	return track(async (say) => {
		if (!existsSync(other()) || !existsSync(staged()))
			throw new Error("No other version is kept.");
		const [have, back] = [await versionOf(staged()), await versionOf(other())];
		if (!back) throw new Error("The kept version does not start.");
		say(`Putting version ${back} back in place…`);
		// A second name for the copy in use, so `cli/tedix` is never missing.
		const aside = `${staged()}.swap-${process.pid}`;
		rmSync(aside, { force: true });
		linkSync(staged(), aside);
		renameSync(other(), staged());
		renameSync(aside, other());
		const { runners } = linkedToApp() ? await reload(say) : { runners: "" };
		return `Back on version ${back}; version ${have} is kept.${runners}`;
	});
}
