import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Leftovers = {
	/** Each leads its own process group and stops the rest when asked to. */
	launchers: number[];
	/** What a launcher that was killed could not stop. */
	servers: number[];
	/** The main process of a database; it ends its own helpers. */
	databases: number[];
};

/**
 * What an earlier run of this app left behind, from a
 * `ps -axo pid=,ppid=,command=` list: programs that run from this app's own
 * data folder and that this run of the app (`own`) did not start.
 */
export function findLeftovers(
	list: string,
	state: string,
	own: number,
): Leftovers {
	const all = list.split("\n").flatMap((line) => {
		const [, pid, parent, command] =
			/^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
		return pid && parent && command
			? [{ pid: Number(pid), parent: Number(parent), command }]
			: [];
	});
	const started = (from: Iterable<number>) => {
		const found = new Set(from);
		for (let size = -1; size !== found.size;) {
			size = found.size;
			for (const { pid, parent } of all) if (found.has(parent)) found.add(pid);
		}
		return found;
	};
	const mine = started([own]);
	const runtime = `${state}/runtime-`;
	const ours = all.filter(
		({ pid, command }) =>
			!mine.has(pid) &&
			(command.startsWith(runtime) || command.startsWith(`node ${runtime}`)),
	);
	const pids = (part: string) =>
		ours.filter(({ command }) => command.includes(part)).map(({ pid }) => pid);
	const launchers = pids("/bin/bun scripts/run-local.ts ");
	const databases = pids("/postgres/bin/postgres -D ");
	const apart = new Set([...launchers, ...started(databases)]);
	return {
		launchers,
		servers: [...started(ours.map(({ pid }) => pid))].filter(
			(pid) => !apart.has(pid),
		),
		databases,
	};
}

/**
 * An app that crashed or was forced to quit leaves its server running, and
 * that server keeps the ports and the database the next one needs. Nothing
 * uses it any more: only one copy of the app runs on a data folder.
 */
export async function stopLeftovers(
	state: string,
	log: (line: string) => void,
): Promise<void> {
	const find = async () =>
		findLeftovers(
			(
				await run("/bin/ps", ["-axwwo", "pid=,ppid=,command="], {
					maxBuffer: 16 * 1024 * 1024,
				})
			).stdout,
			state,
			process.pid,
		);
	const signal = (pids: number[], name: NodeJS.Signals) => {
		for (const pid of pids)
			try {
				process.kill(pid, name);
			} catch {
				// It ended in the meantime.
			}
	};
	const gone = async (part: keyof Leftovers, milliseconds: number) => {
		const until = Date.now() + milliseconds;
		for (;;) {
			const left = (await find())[part];
			if (left.length === 0 || Date.now() > until) return left;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	};
	const found = await find();
	if (!Object.values(found).some((pids) => pids.length > 0)) return;
	log("local: stopping the server an earlier run of the app left behind");
	// The launcher stops its servers, then the database, which writes
	// everything down first.
	signal(found.launchers, "SIGTERM");
	signal(await gone("launchers", 30_000), "SIGKILL");
	signal((await find()).servers, "SIGTERM");
	signal(await gone("servers", 3_000), "SIGKILL");
	// Never killed: PostgreSQL then has to repair its files on the next start.
	signal((await find()).databases, "SIGINT");
	const databases = await gone("databases", 60_000);
	if (databases.length > 0)
		log("local: the database of the earlier run did not stop");
}

/** Each coding app gets a prompt that starts with this, also in its command. */
export const FOLDER_TASK_START =
	"This task was posted in the Tedix workspace for this folder.";

/** Coding apps of an earlier run of the app: nothing waits for their answer. */
export function findLeftAgents(list: string): number[] {
	return list.split("\n").flatMap((line) => {
		const [, pid, command] = /^\s*(\d+)\s+1\s+(.*)$/.exec(line) ?? [];
		return pid && command?.includes(FOLDER_TASK_START) ? [Number(pid)] : [];
	});
}

/** A coding app works on after a crash, and would meet its own next run. */
export async function stopLeftAgents(): Promise<void> {
	const find = async () =>
		findLeftAgents(
			(
				await run("/bin/ps", ["-axwwo", "pid=,ppid=,command="], {
					maxBuffer: 16 * 1024 * 1024,
				})
			).stdout,
		);
	for (const name of ["SIGTERM", "SIGKILL"] as const)
		for (let look = 0; look < 12; look++) {
			const left = await find();
			if (left.length === 0) return;
			if (look === 0)
				for (const pid of left)
					try {
						process.kill(pid, name);
					} catch {
						// It ended in the meantime.
					}
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
}
