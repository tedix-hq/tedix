import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	createReadStream,
	createWriteStream,
	statSync,
} from "node:fs";
import {
	constants,
	copyFile,
	glob,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rename,
	rm,
	statfs,
} from "node:fs/promises";
import { constants as osConstants, setPriority } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";
import { folderAccess } from "./local-folder-access";
import { stopLeftovers } from "./local-leftovers";
import { chooseLocalPorts, localAddress } from "./local-ports";
import { log } from "./log";
import { downloadReleaseAsset } from "./release-download";
import { findWorkspace } from "./update-feed";
import { isDiskFull, problemOf } from "./update-problem";

const run = promisify(execFile);
/**
 * Only for work nobody waits for. When other programs keep the Mac busy, macOS
 * can leave a low-priority child of the app without a processor for minutes.
 */
function yieldToTheMac(child: ChildProcess) {
	if (!child.pid) return;
	try {
		setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
	} catch {
		// It already exited.
	}
}
const ARCHIVE = "local-workspace.tar.gz";
const payload = () => join(process.resourcesPath, ARCHIVE);
/** Unpacked, a runtime takes about four times its archive. */
const UNPACKED_TIMES = 5;
const NEXT_RUNTIME_TIMEOUT_MS = 5 * 60_000;
let processOwner: ChildProcess | undefined;
let ready = false;
let startup: Promise<void> | undefined;
let preparingRuntime: Promise<string> | undefined;
const shutdown = new AbortController();
const localData = () => join(app.getPath("userData"), "Local Workspace");
/** The runtime of a downloaded update that waits for its restart. */
let nextRuntime: string | undefined;
/** Folders an unpack is still filling. */
const filling = new Set<string>();

function runtimeName(source = payload(), appVersion = app.getVersion()) {
	// Local Builds can carry newer workspace code without changing app version.
	const archive = statSync(source, { throwIfNoEntry: false });
	const version = `runtime-${appVersion}`;
	return archive
		? `${version}-${archive.size}-${Math.trunc(archive.mtimeMs)}`
		: version;
}

/**
 * Reports what the first start is doing. `detail` says which step this is
 * and how far along; without it the page shows its general hint.
 */
export type DemoProgress = (message: string, detail?: string) => void;
export type DemoCloudflare = { accountId: string; gateway: string };
export type DemoLocalModel = { port: number; ids: string[] };
type DemoInference = DemoCloudflare | DemoLocalModel;
export type CloudflareAccount = { id: string; name: string };
let activeInference: DemoInference | undefined;

function stop(child: ChildProcess) {
	if (child.pid && child.exitCode === null) {
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			child.kill("SIGTERM");
		}
	}
}

/** Stops the local server without waiting, for an app that must exit now. */
export function stopBundledLocal(): void {
	if (processOwner) stop(processOwner);
}

export function bundledLocalAvailable(): boolean {
	return app.isPackaged && process.platform === "darwin";
}

export function bundledLocalRunning(): boolean {
	return ready;
}

function runtimeUnpacked(): boolean {
	return existsSync(join(localData(), runtimeName(), "bin", "bun"));
}

/** Streams the archive through tar so the share read is known while it unpacks. */
async function unpack(
	directory: string,
	source: string,
	onPercent?: (percent: number) => void,
	background?: AbortSignal,
) {
	if (existsSync(join(directory, "bin", "bun"))) return;
	const temporary = await mkdtemp(join(directory, "..", "install-"));
	filling.add(basename(temporary));
	try {
		const size = statSync(source).size;
		await new Promise<void>((resolve, reject) => {
			const child = spawn("/usr/bin/tar", ["-xzf", "-", "-C", temporary], {
				stdio: ["pipe", "ignore", "ignore"],
				signal: background ?? shutdown.signal,
			});
			if (background) yieldToTheMac(child);
			const archive = createReadStream(source);
			let read = 0;
			let reported = 0;
			archive.on("data", (chunk) => {
				read += chunk.length;
				const percent = Math.min(99, Math.floor((read * 100) / size / 2) * 2);
				if (percent > reported) {
					reported = percent;
					onPercent?.(percent);
				}
			});
			archive.once("error", (error) => {
				child.kill();
				reject(error);
			});
			// tar closing early surfaces through its exit code.
			child.stdin.once("error", () => {});
			archive.pipe(child.stdin);
			child.once("error", reject);
			child.once("exit", (code) =>
				code === 0
					? resolve()
					: reject(new Error("Local workspace extraction failed")),
			);
		});
		await rename(temporary, directory);
	} finally {
		await rm(temporary, { recursive: true, force: true });
		filling.delete(basename(temporary));
	}
}

/** The programs a start runs. macOS checks each when it first runs. */
const PROGRAMS = [
	"bin/bun",
	"postgres/bin/postgres",
	"postgres/bin/initdb",
	"postgres/bin/pg_ctl",
	"node_modules/.bun/@cloudflare+workerd-darwin-*/node_modules/@cloudflare/workerd-darwin-*/bin/workerd",
	"node_modules/.bun/@esbuild+darwin-*/node_modules/@esbuild/darwin-*/bin/esbuild",
];
/** Loads every library they use; one that is no Node module still loads. */
const LOAD_LIBRARIES = `
const { globSync } = require("node:fs");
const { resolve } = require("node:path");
for (const file of globSync(["postgres/lib/**/*.dylib", "node_modules/.bun/*darwin*/**/*.{node,dylib}"]))
	try { process.dlopen({ exports: {} }, resolve(file)); } catch {}
`;

/** Has macOS check new programs now, which otherwise slows their first start. */
async function runOnce(runtime: string, signal: AbortSignal): Promise<void> {
	const once = async (program: string, args: string[]) => {
		const check = run(join(runtime, program), args, {
			cwd: runtime,
			timeout: 60_000,
			signal,
		});
		yieldToTheMac(check.child);
		await check.catch(() => {});
	};
	await once("bin/node", ["-e", LOAD_LIBRARIES]);
	for await (const program of glob(PROGRAMS, { cwd: runtime }))
		await once(program, ["--version"]);
}

/**
 * Unpacks the runtime of a downloaded update while this version still runs, so
 * the start after the restart is as quick as any other. Only where this version
 * has opened Tedix on this Mac, and only a finished unpack gets its name.
 * Without it the new version unpacks when it opens.
 */
export async function prepareNextRuntime(
	bundle: string,
	version: string,
	stop: AbortSignal,
): Promise<void> {
	const source = join(bundle, "Contents", "Resources", ARCHIVE);
	const archive = statSync(source, { throwIfNoEntry: false });
	if (!archive || !runtimeUnpacked()) return;
	const name = runtimeName(source, version);
	const started = Date.now();
	try {
		if (!(await roomToUnpack(source)))
			return log("local: no room to unpack the update before the restart");
		nextRuntime = name;
		await unpack(
			join(localData(), name),
			source,
			undefined,
			AbortSignal.any([
				stop,
				shutdown.signal,
				AbortSignal.timeout(NEXT_RUNTIME_TIMEOUT_MS),
			]),
		);
		log(`local: unpacked ${name} in ${Date.now() - started} ms`);
		await runOnce(
			join(localData(), name),
			AbortSignal.any([stop, shutdown.signal]),
		);
		log(`local: ${name} is ready after ${Date.now() - started} ms`);
	} catch (error) {
		nextRuntime = undefined;
		log(`local: could not unpack ${name} (${String(error)})`);
	}
}

/** Removes the unpacked runtime of an update that was withdrawn or replaced. */
export async function discardNextRuntime(): Promise<void> {
	const name = nextRuntime;
	nextRuntime = undefined;
	if (name && name !== runtimeName())
		await rm(join(localData(), name), { recursive: true, force: true });
}

/** Whether the disk has room to unpack this archive. */
async function roomToUnpack(source: string): Promise<boolean> {
	const { bavail, bsize } = await statfs(localData());
	return bavail * bsize >= statSync(source).size * UNPACKED_TIMES;
}

/**
 * Releases before 0.1.133 kept the key that decrypts stored secrets inside the
 * runtime, so save it beside the data before this version starts.
 */
async function keepOldKey(): Promise<void> {
	const state = localData();
	const workspace = join(state, "workspace");
	if (!existsSync(workspace)) return;
	for (const name of await readdir(state))
		if (name.startsWith("runtime-"))
			await copyFile(
				join(state, name, "apps/api/.wrangler/local-master-key"),
				join(workspace, "local-master-key"),
				constants.COPYFILE_EXCL,
			).catch((error: NodeJS.ErrnoException) => {
				// No key was made, or a newer one is already in place.
				if (error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
			});
}

/**
 * Deletes the runtimes of earlier builds (gigabytes each) and what an
 * interrupted unpack left behind. That is slow work for the disk, so it waits
 * until Tedix on this Mac has opened. The app also calls it a while after every
 * start, so an update frees the space even when nobody opens it again.
 */
export async function removeOldRuntimes(): Promise<void> {
	const state = localData();
	const current = runtimeName();
	const old = (await readdir(state).catch(() => [])).filter(
		(name) =>
			(name.startsWith("runtime-") &&
				name !== current &&
				name !== nextRuntime) ||
			(name.startsWith("install-") && !filling.has(name)),
	);
	if (!old.length) return;
	await keepOldKey();
	for (const name of old) {
		await rm(join(state, name), { recursive: true, force: true });
		log(`local: removed the old files ${name}`);
	}
}

/** Whether Tedix on this Mac is opening; it removes old files itself then. */
export const bundledLocalStarting = () => startup !== undefined;

async function downloadWorkspace(file: string, progress: DemoProgress) {
	progress("Looking for the files Tedix needs to run on this Mac");
	try {
		const asset = await findWorkspace(shutdown.signal);
		if (!asset)
			throw new LocalStartError(
				"This version of Tedix has no local workspace for this Mac. Try again later or check for updates.",
			);
		const size = Math.ceil(asset.size / 1_000_000);
		const message = `Downloading what Tedix needs to run on this Mac (${size} MB)`;
		progress(message);
		await downloadReleaseAsset(
			asset,
			file,
			shutdown.signal,
			(received, total) => {
				progress(`${message} · ${Math.floor((received * 100) / total)}%`);
			},
		);
	} catch (error) {
		if (error instanceof LocalStartError) throw error;
		throw new LocalStartError(
			isDiskFull(error)
				? "There isn’t enough room for the local workspace. Free some space on this Mac and try again."
				: problemOf(error)?.kind === "damaged"
					? "The downloaded files didn’t match this version of Tedix. Tedix removed them. Try again."
					: "Tedix couldn’t download the local workspace. Check your internet connection and try again.",
			String(error),
		);
	}
}

export function prepareRuntime(progress: DemoProgress): Promise<string> {
	return (preparingRuntime ??= (async () => {
		const state = localData();
		await mkdir(state, { recursive: true, mode: 0o700 });
		await keepOldKey();
		const runtime = join(state, runtimeName());
		shutdown.signal.throwIfAborted();
		if (runtimeUnpacked()) return runtime;
		const bundled = existsSync(payload());
		const source = bundled ? payload() : join(state, ARCHIVE);
		try {
			if (!bundled) await downloadWorkspace(source, progress);
			if (!(await roomToUnpack(source))) await removeOldRuntimes();
			await unpack(runtime, source, (percent) =>
				progress(
					"Unpacking Tedix on this Mac",
					stageDetail("unpack", true, `${percent}%`),
				),
			);
		} finally {
			if (!bundled) await rm(source, { force: true });
		}
		shutdown.signal.throwIfAborted();
		return runtime;
	})().finally(() => {
		preparingRuntime = undefined;
	}));
}

async function wrangler(runtime: string, args: string[], timeout: number) {
	return run(
		join(runtime, "bin", "node"),
		[join(runtime, "node_modules", "wrangler", "bin", "wrangler.js"), ...args],
		{
			cwd: runtime,
			env: {
				HOME: process.env.HOME,
				TMPDIR: process.env.TMPDIR,
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				WRANGLER_SEND_METRICS: "false",
			},
			timeout,
			signal: shutdown.signal,
		},
	);
}

export async function cloudflareAccounts(
	runtime: string,
): Promise<CloudflareAccount[]> {
	const { stdout } = await wrangler(runtime, ["whoami", "--json"], 25_000);
	const { accounts } = JSON.parse(stdout) as { accounts?: CloudflareAccount[] };
	return (accounts ?? []).filter(
		(account) =>
			typeof account.id === "string" &&
			/^[a-f0-9]{32}$/i.test(account.id) &&
			typeof account.name === "string",
	);
}

/**
 * Whether a failed `wrangler whoami --json` means no one is signed in, which
 * Wrangler reports as `{"loggedIn":false}` on stdout with a non-zero exit.
 * A crash, timeout or unreadable output is a different failure.
 */
export function cloudflareSignedOut(error: unknown): boolean {
	const stdout = (error as { stdout?: unknown } | null)?.stdout;
	if (typeof stdout !== "string") return false;
	try {
		return (JSON.parse(stdout) as { loggedIn?: unknown })?.loggedIn === false;
	} catch {
		return false;
	}
}

export async function signInToCloudflare(runtime: string): Promise<void> {
	await wrangler(
		runtime,
		[
			"login",
			"--scopes",
			"account:read",
			"user:read",
			"workers_scripts:write",
			"ai:write",
		],
		300_000,
	);
}

export const demoInference = () => activeInference;

/** A short reason for people, with the technical part kept for Details. */
export class LocalStartError extends Error {
	constructor(
		message: string,
		readonly details?: string,
	) {
		super(message);
	}
}

/**
 * Picks the line that explains why the local runtime stopped: a fatal runtime
 * error first, then a Wrangler or script error, from the newest output.
 */
export function startupFailureReason(output: string): string {
	const lines = output
		.replace(/\x1b\[[0-9;]*m/g, "")
		.split("\n")
		.map((line) => line.replace(/^[#\s]+/, "").trim())
		.filter(Boolean)
		.reverse();
	const line =
		lines.find((text) => text.startsWith("Fatal ")) ??
		lines
			.find((text) => /^✘ \[ERROR\]/.test(text))
			?.replace(/^✘ \[ERROR\]\s*/, "") ??
		lines.find((text) => /^error:/i.test(text) && !/exited with/.test(text));
	// The launcher names the step it gave up on; see scripts/lib/local-wait.ts.
	const step = lines.find((text) => text.startsWith("Could not start "));
	if (line?.includes("CodeRange"))
		return "The Workers runtime couldn’t reserve memory for compiled code (V8 CodeRange). macOS may block this in a signed build or in a virtual machine without JIT support.";
	const what = step
		? `${step.slice(0, 300)}.`
		: "Tedix on this Mac stopped while starting.";
	return line
		? `${what} The log says: ${line.slice(0, 300).replace(/\.$/, "")}.`
		: what;
}

/** What the launcher prints while slow servers still work on starting. */
const BUSY = "This computer is busy.";

const STAGES = ["database", "services"] as const;
type Stage = (typeof STAGES)[number];

const STAGE_HINTS: Record<Stage, string> = {
	database: "Setting up the database is the longest part of a first start.",
	services: "Starting the parts that run on this Mac.",
};

/**
 * "Step 2 of 4" for the page under the stage name. A start that finds its
 * files already unpacked has no unpacking step and one step fewer.
 */
export function stageDetail(
	stage: Stage | "unpack",
	unpacking: boolean,
	progress?: string,
): string {
	const offset = unpacking ? 1 : 0;
	const step = stage === "unpack" ? 1 : STAGES.indexOf(stage) + 1 + offset;
	const hint =
		stage === "unpack"
			? "This happens once after Tedix is installed or updated."
			: STAGE_HINTS[stage];
	return `Step ${step} of ${STAGES.length + offset}${progress ? ` · ${progress}` : ""}. ${hint}`;
}

async function start(progress: DemoProgress, inference?: DemoInference | null) {
	const state = localData();
	progress("Getting Tedix ready on this Mac");
	const unpacking = !runtimeUnpacked();
	const runtime = await prepareRuntime(progress);
	progress("Checking the files Tedix needs");
	const sourceSha = (
		await readFile(join(runtime, "source-sha"), "utf8")
	).trim();
	if (!/^[a-f0-9]{40}$/.test(sourceSha))
		throw new Error("Local workspace is missing its build version.");
	const log = createWriteStream(join(state, "startup.log"), {
		flags: "w",
		mode: 0o600,
	});
	log.on("error", () => {});
	// macOS can take longer than the launcher's normal five-second PATH check
	// to verify the bundled binary on first use.
	try {
		await run(join(runtime, "bin", "node"), ["--version"], {
			timeout: 120_000,
			signal: shutdown.signal,
		});
	} catch (error) {
		log.end(String(error));
		throw error;
	}
	const local = inference && "port" in inference ? inference : null;
	const cloudflare = inference && "accountId" in inference ? inference : null;
	const folders = await folderAccess();
	const ports = await chooseLocalPorts();
	const child = spawn(
		join(runtime, "bin", "bun"),
		[
			"scripts/run-local.ts",
			"--desktop",
			"--no-install",
			"--verbose",
			...(cloudflare
				? [
						"--inference",
						`--workers-ai-account=${cloudflare.accountId}`,
						cloudflare.gateway
							? `--ai-gateway=${cloudflare.gateway}`
							: "--ai-routing=direct",
					]
				: local
					? ["--inference=local"]
					: []),
		],
		{
			cwd: runtime,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				HOME: process.env.HOME,
				TMPDIR: process.env.TMPDIR,
				PATH: `${join(runtime, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
				TEDIX_LOCAL_PERSIST_TO: join(state, "workspace"),
				// The Postgres this build bundles. Without it the launcher looks for
				// Docker, which a Mac without developer tools does not have.
				TEDIX_LOCAL_POSTGRES_DIR: join(runtime, "postgres"),
				TEDIX_BUILD_SHA: sourceSha,
				// The app ships everything built; see scripts/lib/local-apps.ts.
				TEDIX_LOCAL_REUSE_BUILDS: "1",
				TEDIX_LOCAL_API_PORT: String(ports.api),
				TEDIX_LOCAL_OS_PORT: String(ports.os),
				TEDIX_LOCAL_MCP_PORT: String(ports.mcp),
				TEDIX_LOCAL_MCP_UI_PORT: String(ports.chatViews),
				...(local
					? {
							TEDIX_LOCAL_MODEL_BASE_URL: `http://127.0.0.1:${local.port}/v1`,
							TEDIX_LOCAL_MODEL_IDS: local.ids.join(","),
						}
					: {}),
				TEDIX_LOCAL_FOLDER_URL: folders.url,
				TEDIX_LOCAL_FOLDER_KEY: folders.key,
				CI: "1",
				WRANGLER_SEND_METRICS: "false",
				ASTRO_TELEMETRY_DISABLED: "1",
			},
		},
	);
	processOwner = child;
	child.stdout.pipe(log, { end: false });
	child.stderr.pipe(log, { end: false });
	child.once("close", () => {
		if (!log.writableEnded) log.end();
		processOwner = undefined;
		ready = false;
		activeInference = undefined;
	});
	await new Promise<void>((resolve, reject) => {
		// The launcher gives up on servers that hang. This is for a step before
		// them, so every new step and every sign of work starts it again.
		const timeout = setTimeout(() => {
			stop(child);
			finish(
				new LocalStartError(
					"Tedix on this Mac took too long to start. Try again, or restart your Mac first.",
					`One step didn’t finish within 10 minutes. The full log is in ${join(state, "startup.log")}.`,
				),
			);
		}, 600_000);
		let tail = "";
		let phase = -1;
		const milestones = [
			[
				"Starting local Postgres",
				"database",
				"Starting the database on this Mac",
			],
			["Preparing the database", "database", "Preparing your workspace"],
			[
				"Adding the sample company",
				"database",
				"Adding a sample project and files",
			],
			[
				"Building the screens",
				// Only a start that needs other screens than the app ships.
				"database",
				"Building the screens Tedix shows",
			],
			["→ Starting Tedix", "services", "Starting Tedix on this Mac"],
			[
				"Adding the sample files",
				"services",
				"Putting the sample files in place",
			],
		] as const;
		function finish(error?: Error) {
			clearTimeout(timeout);
			child.stdout.off("data", read);
			child.stderr.off("data", keepOutput);
			if (error) {
				reject(error);
				return;
			}
			child.stdout.unpipe(log);
			child.stderr.unpipe(log);
			log.end();
			// Keep draining the pipes so runtime output cannot block the child.
			child.stdout.resume();
			child.stderr.resume();
			resolve();
		}
		let output = "";
		function keepOutput(chunk: Buffer) {
			output = (output + chunk.toString()).slice(-32_768);
		}
		function read(chunk: Buffer) {
			keepOutput(chunk);
			tail = (tail + chunk.toString()).slice(-4096);
			for (const [index, [marker, stage, message]] of milestones.entries())
				if (index > phase && tail.includes(marker)) {
					phase = index;
					timeout.refresh();
					progress(message, stageDetail(stage, unpacking));
				}
			if (chunk.includes(BUSY)) {
				timeout.refresh();
				progress(
					"Your Mac is busy. Tedix is still starting",
					stageDetail("services", unpacking),
				);
			}
			if (!tail.includes(`Tedix OS: ${localAddress("os")}`)) return;
			ready = true;
			activeInference = inference ?? undefined;
			finish();
		}
		child.stdout.on("data", read);
		child.stderr.on("data", keepOutput);
		child.once("error", finish);
		child.once("close", () =>
			finish(
				new LocalStartError(
					"Tedix on this Mac stopped while starting. Try again in a moment.",
					`${startupFailureReason(output)} The full log is in ${join(state, "startup.log")}.`,
				),
			),
		);
	});
}

export function startBundledLocal(
	progress: DemoProgress,
	inference?: DemoInference | null,
): Promise<void> {
	if (
		ready &&
		(inference === undefined ||
			JSON.stringify(inference ?? null) ===
				JSON.stringify(activeInference ?? null))
	)
		return Promise.resolve();
	return (startup ??= (async () => {
		if (processOwner) {
			const exited = once(processOwner, "close");
			stop(processOwner);
			await exited;
		}
		await stopLeftovers(localData(), log).catch((error) =>
			log(`local: could not look for an earlier server (${String(error)})`),
		);
		await start(progress, inference);
		void removeOldRuntimes().catch((error) =>
			log(`local: could not remove old files (${String(error)})`),
		);
	})().finally(() => {
		startup = undefined;
	}));
}

app.on("will-quit", (event) => {
	// The launcher stops PostgreSQL on exit. A replacement app can otherwise
	// attach to the old database just as it shuts down.
	if (processOwner) event.preventDefault();
	if (shutdown.signal.aborted) return;
	shutdown.abort();
	if (!processOwner) return;
	processOwner.once("close", () => app.quit());
	stop(processOwner);
});
