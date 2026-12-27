import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { DISPATCHER_HEALTH_REPORT_INTERVAL_MS } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	type FseventsdEpisode,
	fseventsdMarker,
	GIB,
	readFseventsdEpisode,
} from "./fseventsd-hold";
import { redact } from "./hooks/decision-capture-redact";
import { laneCommand } from "./lane-command";
import { notifyMacOwner } from "./supervise-login";
import { configDir, supervisorLog } from "./supervise-runtime";

/** Normal is 5-10 MB. A leak has reached 80 GiB within hours. */
const ALERT_BYTES = 2 * GIB;
/** Hovering around the limit is one episode; a real drop ends it. */
const REARM_BYTES = ALERT_BYTES / 2;
/** While runs are held, the owner is reminded this often. */
const REMIND_MS = 60 * 60_000;
const COMMAND_TIMEOUT_MS = 30_000;
const SNAPSHOT_LINE_LIMIT = 500;

interface Reading {
	pid: number;
	bytes: number;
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
 * One check of the macOS file event service. It alerts past 2 GiB, again each
 * time the memory doubles, and holds new runs once it takes an eighth of the
 * Mac's memory. The free-memory floor does not catch this: macOS swaps the
 * service out and keeps pages available until the swap files fill the disk.
 */
export function fseventsdCheck(
	env: NodeJS.ProcessEnv,
	deps: FseventsdDeps = {
		read: readFseventsd,
		processes: listProcesses,
		notify: notifyMacOwner,
	},
	physicalBytes = totalmem(),
	now: () => number = Date.now,
): () => Promise<void> {
	const directory = join(configDir(env), "supervisor");
	const marker = fseventsdMarker(configDir(env));
	const holdBytes = Math.max(2 * ALERT_BYTES, physicalBytes / 8);
	// Saved, so a supervisor restart does not repeat the alert.
	let episode: FseventsdEpisode | undefined = readFseventsdEpisode(
		configDir(env),
	);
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
	const size = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;
	const alert = (reading: Reading, held: boolean) =>
		deps.notify(
			held
				? "Restart needed: Tedix is holding new runs"
				: "This Mac’s file event service needs a restart",
			`fseventsd uses ${size(reading.bytes)} of memory; about 10 MB is normal. Run “sudo killall fseventsd” in Terminal. It asks for an admin password. ${held ? "Tedix starts no new run until you do." : `Past ${size(holdBytes)} Tedix holds new runs.`}`,
		);

	return async () => {
		const reading = await deps.read();
		if (!reading) {
			if (!unreadable)
				supervisorLog(env, "fseventsd: could not read its memory use");
			unreadable = true;
			return;
		}
		unreadable = false;
		// A different process is a new growth, even if no check saw the drop.
		if (
			episode &&
			(reading.bytes < REARM_BYTES || episode.pid !== reading.pid)
		) {
			episode = undefined;
			rmSync(marker, { force: true });
		}
		if (!episode && reading.bytes <= ALERT_BYTES) return;
		const at = now();
		const held = reading.bytes >= holdBytes;
		const grown = !episode || reading.bytes >= 2 * (episode.bytes ?? 0);
		const step = grown || (held && !episode?.held);
		const due = step || (held && at - episode!.alertedAt >= REMIND_MS);
		if (!due && episode!.notified) {
			episode = { ...episode!, held, checkedAt: at };
			save("fseventsd-alert.json", JSON.stringify(episode));
			return;
		}
		// Each growth step keeps its own list, to compare who was running.
		let saved = "";
		if (step) {
			const processes = await deps.processes();
			const path =
				processes &&
				save(
					`fseventsd-${new Date(at).toISOString().replace(/[:.]/g, "-")}.txt`,
					processes,
				);
			saved = path
				? `; processes saved to ${path}`
				: "; the process list could not be saved";
		}
		const notified = alert(reading, held);
		if (due)
			supervisorLog(
				env,
				`fseventsd: ${size(reading.bytes)} of memory (pid ${reading.pid})${held ? "; new runs are held" : ""}${saved}; ${notified ? "owner alerted" : "the alert was not shown, trying again"}`,
			);
		episode = {
			pid: reading.pid,
			notified,
			bytes: due ? reading.bytes : episode!.bytes,
			alertedAt: due ? at : episode!.alertedAt,
			checkedAt: at,
			held,
		};
		save("fseventsd-alert.json", JSON.stringify(episode));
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
