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
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rename,
	rm,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";
import { log } from "./log";

const run = promisify(execFile);
const payload = () => join(process.resourcesPath, "local-workspace.tar.gz");
let processOwner: ChildProcess | undefined;
let ready = false;
let startup: Promise<void> | undefined;
let preparingRuntime: Promise<string> | undefined;
const shutdown = new AbortController();
const localData = () => join(app.getPath("userData"), "Local Workspace");

function runtimeName(): string {
	// Local Builds can carry newer workspace code without changing app version.
	const archive = statSync(payload(), { throwIfNoEntry: false });
	const version = `runtime-${app.getVersion()}`;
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

export function bundledLocalAvailable(): boolean {
	return app.isPackaged && existsSync(payload());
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
	onPercent?: (percent: number) => void,
) {
	if (existsSync(join(directory, "bin", "bun"))) return;
	const temporary = await mkdtemp(join(directory, "..", "install-"));
	try {
		const size = statSync(payload()).size;
		await new Promise<void>((resolve, reject) => {
			const child = spawn("/usr/bin/tar", ["-xf", "-", "-C", temporary], {
				stdio: ["pipe", "ignore", "ignore"],
				signal: shutdown.signal,
			});
			const archive = createReadStream(payload());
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
	}
}

/**
 * Earlier versions kept the key that decrypts stored secrets inside the
 * runtime, so save it beside the data before that runtime goes.
 */
async function removeRuntime(name: string): Promise<void> {
	const state = localData();
	const workspace = join(state, "workspace");
	if (name.startsWith("runtime-") && existsSync(workspace))
		await copyFile(
			join(state, name, "apps/api/.wrangler/local-master-key"),
			join(workspace, "local-master-key"),
			constants.COPYFILE_EXCL,
		).catch((error: NodeJS.ErrnoException) => {
			// No key was made, or a newer one is already in place.
			if (error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
		});
	await rm(join(state, name), { recursive: true, force: true });
}

/**
 * Deletes the Local Workspace runtimes of earlier builds (gigabytes
 * each). Runs once at every start, so an update frees the space even when
 * Local Workspace is never opened again.
 */
export async function removeOldRuntimes(): Promise<void> {
	const state = localData();
	const current = runtimeName();
	for (const name of await readdir(state).catch(() => []))
		if (name.startsWith("runtime-") && name !== current) {
			await removeRuntime(name);
			log(`local: removed the old runtime ${name}`);
		}
}

function prepareRuntime(
	onPercent?: (percent: number) => void,
): Promise<string> {
	return (preparingRuntime ??= (async () => {
		const state = localData();
		await mkdir(state, { recursive: true, mode: 0o700 });
		const current = runtimeName();
		const runtime = join(state, current);
		await unpack(runtime, onPercent);
		shutdown.signal.throwIfAborted();
		// Each version unpacks to gigabytes. Drop earlier versions and anything
		// an interrupted unpack left behind, without holding up the start.
		void readdir(state)
			.then((names) =>
				Promise.all(
					names
						.filter(
							(name) =>
								(name.startsWith("runtime-") && name !== current) ||
								name.startsWith("install-"),
						)
						.map(removeRuntime),
				),
			)
			.catch(() => {});
		return runtime;
	})().finally(() => {
		preparingRuntime = undefined;
	}));
}

async function wrangler(args: string[], timeout: number) {
	const runtime = await prepareRuntime();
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

export async function cloudflareAccounts(): Promise<CloudflareAccount[]> {
	const { stdout } = await wrangler(["whoami", "--json"], 25_000);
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

export async function signInToCloudflare(): Promise<void> {
	await wrangler(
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
	if (line?.includes("CodeRange"))
		return "The Workers runtime couldn’t reserve memory for compiled code (V8 CodeRange). macOS may block this in a signed build or in a virtual machine without JIT support.";
	return line
		? `Tedix on this Mac stopped while starting: ${line.slice(0, 300)}`
		: "Tedix on this Mac stopped while starting.";
}

const STAGES = ["database", "screens", "services"] as const;
type Stage = (typeof STAGES)[number];

const STAGE_HINTS: Record<Stage, string> = {
	database: "Setting up the database is the longest part of a first start.",
	screens: "Building the screens Tedix shows. Almost there.",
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

/** The newest "(N of M)" the launcher printed while applying migrations. */
export function migrationProgress(
	output: string,
): { applied: number; total: number } | undefined {
	const found = [
		...output.matchAll(/Applying database migrations \((\d+) of (\d+)\)/g),
	].at(-1);
	return found
		? { applied: Number(found[1]), total: Number(found[2]) }
		: undefined;
}

async function start(progress: DemoProgress, inference?: DemoInference | null) {
	const state = localData();
	progress("Getting Tedix ready on this Mac");
	const unpacking = !runtimeUnpacked();
	const runtime = await prepareRuntime((percent) =>
		progress(
			"Unpacking Tedix on this Mac",
			stageDetail("unpack", true, `${percent}%`),
		),
	);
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
			timeout: 30_000,
			signal: shutdown.signal,
		});
	} catch (error) {
		log.end(String(error));
		throw error;
	}
	const local = inference && "port" in inference ? inference : null;
	const cloudflare = inference && "accountId" in inference ? inference : null;
	const child = spawn(
		join(runtime, "bin", "bun"),
		[
			"scripts/run-local.ts",
			"--demo",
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
				...(local
					? {
							TEDIX_LOCAL_MODEL_BASE_URL: `http://127.0.0.1:${local.port}/v1`,
							TEDIX_LOCAL_MODEL_IDS: local.ids.join(","),
						}
					: {}),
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
		const timeout = setTimeout(() => {
			stop(child);
			finish(
				new LocalStartError(
					"Tedix on this Mac took too long to start. Try again, or restart your Mac first.",
					`Startup didn’t finish within 10 minutes. The full log is in ${join(state, "startup.log")}.`,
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
			[
				"Carrying your existing local data",
				"database",
				"Moving your existing data to the new database",
			],
			[
				"Applying isolated local database migrations",
				"database",
				"Preparing your workspace",
			],
			[
				"Seeding the optional deterministic demo workspace",
				"database",
				"Adding a sample project and files",
			],
			[
				"Building the Tedix OS Worker and assets",
				"screens",
				"Getting your workspace ready to open",
			],
			[
				"Starting the API, MCP gateway and Tedix OS",
				"services",
				"Starting Tedix on this Mac",
			],
			[
				"Provisioning seeded workspace file storage",
				"services",
				"Putting the sample files in place",
			],
		] as const;
		let counted = "";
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
					counted = "";
					progress(message, stageDetail(stage, unpacking));
				}
			const migrations =
				milestones[phase]?.[1] === "database"
					? migrationProgress(tail)
					: undefined;
			if (migrations) {
				const text = `${migrations.applied} of ${migrations.total}`;
				if (text !== counted) {
					counted = text;
					progress(
						"Preparing your workspace",
						stageDetail("database", unpacking, `${text} setup parts`),
					);
				}
			}
			if (!tail.includes("Tedix OS: http://localhost:3030")) return;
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
					output.includes("Could not carry your local data forward")
						? "Tedix couldn’t move your existing data to this version. Your data is unchanged. Try again in a moment."
						: "Tedix on this Mac stopped while starting. Try again in a moment.",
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
		await start(progress, inference);
	})().finally(() => {
		startup = undefined;
	}));
}

app.on("will-quit", () => {
	shutdown.abort();
	if (processOwner) stop(processOwner);
});
