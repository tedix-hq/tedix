import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DISPATCHER_HEALTH_REPORT_INTERVAL_MS } from "@tedix/api-contract/schemas/dispatcher-health";
import { redact } from "./hooks/decision-capture-redact";
import { laneCommand } from "./lane-command";
import { notifyMacOwner } from "./supervise-login";
import { configDir, supervisorLog } from "./supervise-runtime";

const GIB = 1024 ** 3;
/** Normal is 5-10 MB. A leak has reached 80 GiB within hours. */
const ALERT_BYTES = 2 * GIB;
/** Hovering around the limit is one episode; a real drop ends it. */
const REARM_BYTES = ALERT_BYTES / 2;
const COMMAND_TIMEOUT_MS = 30_000;
const SNAPSHOT_LINE_LIMIT = 500;

interface Reading {
	pid: number;
	bytes: number;
}

/** The current episode. Saved so a supervisor restart does not repeat it. */
interface Episode {
	pid: number;
	notified: boolean;
}

/** The `mem` column of `top`: "5312K", "77G", with an optional change mark. */
export function parseTopMemory(output: string): number | undefined {
	const match = output
		.trim()
		.split("\n")
		.at(-1)
		?.trim()
		.match(/^(\d+(?:\.\d+)?)([BKMGT])[+-]?$/);
	if (!match) return undefined;
	return Number(match[1]) * 1024 ** "BKMGT".indexOf(match[2]!);
}

async function readFseventsd(): Promise<Reading | undefined> {
	const options = { timeout: COMMAND_TIMEOUT_MS };
	const found = await laneCommand(
		"/usr/bin/pgrep",
		["-x", "fseventsd"],
		options,
	);
	const pid = Number(found.stdout.trim());
	if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
	// A root process: only setuid tools like top may read its footprint.
	const top = await laneCommand(
		"/usr/bin/top",
		["-l", "1", "-pid", String(pid), "-stats", "mem"],
		options,
	);
	const bytes = top.status === 0 ? parseTopMemory(top.stdout) : undefined;
	return bytes === undefined ? undefined : { pid, bytes };
}

/** States and start times help find the client that stopped reading events. */
async function listProcesses(): Promise<string | undefined> {
	const ps = await laneCommand(
		"/bin/ps",
		["-axwwo", "pid,ppid,user,stat,lstart,rss,command"],
		{ timeout: COMMAND_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
	);
	if (ps.status !== 0) return undefined;
	return ps.stdout
		.split("\n")
		.map((line) => redact(line, SNAPSHOT_LINE_LIMIT)[0])
		.join("\n");
}

export interface FseventsdDeps {
	read: () => Promise<Reading | undefined>;
	processes: () => Promise<string | undefined>;
	notify: (title: string, message: string) => boolean;
}

/**
 * One check of the macOS file event service. It alerts once per episode and
 * never holds runners back: the free-memory floor does that.
 */
export function fseventsdCheck(
	env: NodeJS.ProcessEnv,
	deps: FseventsdDeps = {
		read: readFseventsd,
		processes: listProcesses,
		notify: notifyMacOwner,
	},
): () => Promise<void> {
	const directory = join(configDir(env), "supervisor");
	const marker = join(directory, "fseventsd-alert.json");
	let episode: Episode | undefined;
	try {
		episode = JSON.parse(readFileSync(marker, "utf8")) as Episode;
	} catch {
		// No episode is open.
	}
	let unreadable = false;

	const save = (name: string, text: string) => {
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			const path = join(directory, name);
			writeFileSync(path, text, { mode: 0o600 });
			return path;
		} catch {
			return undefined;
		}
	};
	const alert = (reading: Reading) => {
		const notified = deps.notify(
			"This Mac’s file event service needs a restart",
			`fseventsd uses ${(reading.bytes / GIB).toFixed(1)} GiB of memory; about 10 MB is normal. To fix it, run “sudo killall fseventsd” in Terminal. It asks for an admin password.`,
		);
		episode = { pid: reading.pid, notified };
		save("fseventsd-alert.json", JSON.stringify(episode));
		return notified;
	};

	return async () => {
		const reading = await deps.read();
		if (!reading) {
			if (!unreadable)
				supervisorLog(env, "fseventsd: could not read its memory use");
			unreadable = true;
			return;
		}
		unreadable = false;
		if (episode && reading.bytes < REARM_BYTES) {
			episode = undefined;
			rmSync(marker, { force: true });
		}
		if (reading.bytes <= ALERT_BYTES) return;
		// A different process is a new growth, even if no check saw the drop.
		if (episode?.pid === reading.pid) {
			if (!episode.notified) alert(reading);
			return;
		}
		const processes = await deps.processes();
		const snapshot =
			processes &&
			save(
				`fseventsd-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`,
				processes,
			);
		const notified = alert(reading);
		supervisorLog(
			env,
			`fseventsd: ${(reading.bytes / GIB).toFixed(1)} GiB of memory (pid ${reading.pid}); ${snapshot ? `processes saved to ${snapshot}` : "the process list could not be saved"}; ${notified ? "owner alerted" : "the alert was not shown, trying again"}`,
		);
	};
}

/**
 * Check as often as the full health report. Each read costs over a second of
 * CPU, too much for the live health tick every few seconds.
 */
export function startFseventsdWatch(env: NodeJS.ProcessEnv): () => void {
	if (process.platform !== "darwin") return () => {};
	const check = fseventsdCheck(env);
	const run = () =>
		void check().catch((error) =>
			supervisorLog(
				env,
				`fseventsd: check failed: ${String(error).slice(0, 200)}`,
			),
		);
	run();
	const timer = setInterval(run, DISPATCHER_HEALTH_REPORT_INTERVAL_MS);
	return () => clearInterval(timer);
}
