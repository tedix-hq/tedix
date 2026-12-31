import { spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fetchPushMain } from "./push-fetch";
import { atomicWrite, readPushTicket } from "./push-ticket";
import {
	PUSH_STARTUP_MS,
	retryTimeout,
	runLocalBounded,
	startupGit,
	TIMED_OUT,
} from "./push-timeout";

/** Pin the queue and its imports to one fetched main snapshot, keeping the lane's cwd. */
export async function runCurrentQueue(): Promise<number> {
	const assigned = process.argv.includes("--assigned");
	const deadline = Date.now() + PUSH_STARTUP_MS;
	const git = (...args: string[]) => {
		const result = startupGit(args, { encoding: "utf8" }, deadline);
		if (result.status !== 0)
			throw new Error(result.stderr || result.error?.message || "git failed");
		return result.stdout.trim();
	};
	const fetch = retryTimeout(
		"git fetch origin/main for the queue",
		deadline,
		[30_000, 60_000, 90_000],
		(ms) =>
			fetchPushMain(
				process.cwd(),
				process.env,
				Math.min(deadline, Date.now() + ms),
			),
		true,
	);
	if (fetch.status !== 0)
		throw new Error(fetch.stderr || fetch.error?.message || "git fetch failed");
	const main = git("rev-parse", "origin/main");
	const candidate = process.argv.includes("--queue-candidate");
	const sha = candidate ? git("rev-parse", "HEAD") : main;
	if (candidate) {
		const ancestry = startupGit(
			["merge-base", "--is-ancestor", main, sha],
			{ encoding: "utf8" },
			deadline,
		);
		if (ancestry.status !== 0)
			throw new Error(
				"Queue candidate must contain freshly fetched origin/main; rebase first",
			);
	}
	const common = resolve(git("rev-parse", "--git-common-dir"));
	const snapshots = join(common, "push-code");
	mkdirSync(snapshots, { recursive: true });
	const snapshot = mkdtempSync(join(snapshots, "queue-"));
	let spawned = false;
	try {
		const archive = startupGit(
			["archive", "--format=tar", sha, "scripts"],
			{ encoding: "buffer", maxBuffer: 32 * 1024 * 1024 },
			deadline,
			30_000,
		);
		if (archive.status !== 0)
			throw new Error("could not archive current queue");
		const unpack = retryTimeout(
			"unpacking the queue",
			deadline,
			[PUSH_STARTUP_MS],
			(ms) =>
				runLocalBounded(["tar", "-xf", "-", "-C", snapshot], ms, {
					encoding: "utf8",
					input: archive.stdout,
				}),
			true,
		);
		if (unpack.status !== 0) throw new Error("could not unpack current queue");
		const detach = process.argv.includes("--detach");
		if (detach && !existsSync(join(snapshot, "scripts/dev/push-ticket.ts")))
			throw new Error("The fetched queue does not yet support --detach");
		console.log(
			`push: queue logic from ${candidate ? "committed candidate" : "origin/main"} ${sha.slice(0, 12)}.`,
		);
		const log = resolve(git("rev-parse", "--git-path", "tedix-push.log"));
		const pointer = assigned
			? resolve(git("rev-parse", "--git-path", "tedix-push-ticket"))
			: undefined;
		const temporaryLog = join(snapshot, "push.log");
		const logWriter = openSync(temporaryLog, "a", 0o600);
		let logReader: number | undefined;
		try {
			// Keep our own read offset and hold the file open if the worker removes its snapshot.
			logReader = openSync(temporaryLog, "r");
			// A later invocation gets its own file, even if this one is still writing.
			const latestLog = join(snapshot, "latest.log");
			linkSync(temporaryLog, latestLog);
			renameSync(latestLog, log);
			const arrival = process.argv.includes("--priority") ? 0 : Date.now();
			const worker = spawn(
				process.execPath,
				[join(snapshot, "scripts/dev/push-queue.ts"), ...process.argv.slice(2)],
				{
					detached: true,
					stdio: ["ignore", logWriter, logWriter],
					env: {
						...process.env,
						TEDIX_PUSH_QUEUE_SNAPSHOT: sha,
						TEDIX_PUSH_QUEUE_ARRIVAL: String(arrival),
						TEDIX_PUSH_QUEUE_STARTUP_DEADLINE: String(deadline),
					},
				},
			);
			spawned = worker.pid !== undefined;
			let exitCode: number | undefined;
			worker.once("error", (error) => {
				console.error(error.message);
				exitCode = 1;
			});
			worker.once("exit", (code) => {
				exitCode = code ?? 1;
			});
			const id = `${arrival}-${worker.pid}`;
			// Give the runner custody even if startup loses its follower.
			if (pointer && spawned) atomicWrite(pointer, id);
			if (detach) {
				while (exitCode === undefined && !readPushTicket(common, id))
					await Bun.sleep(100);
				if (readPushTicket(common, id)) {
					console.log(
						`push: queued ticket ${id}; check with bun run push --status ${id}.`,
					);
					worker.unref();
					return 0;
				}
			}
			if (assigned && exitCode === TIMED_OUT) {
				console.error(
					readFileSync(logReader, "utf8").trim().split("\n").at(-1),
				);
				return TIMED_OUT;
			}
			console.log(
				`push: follow this push at ${log}, or check with bun run push --status. Keep this session open until it prints its result: a push still queued when the session's Work Attempt ends is refused at Work authorization.`,
			);

			// The caller only follows output. A timeout can kill its process group
			// without killing the separate process that owns the queue ticket.
			const buffer = Buffer.alloc(64 * 1024);
			let offset = 0;
			for (;;) {
				const count = readSync(logReader, buffer, 0, buffer.length, offset);
				if (count > 0) {
					offset += count;
					await new Promise<void>((done) =>
						process.stdout.write(buffer.subarray(0, count), () => done()),
					);
				} else if (exitCode !== undefined) {
					return exitCode;
				} else {
					await Bun.sleep(200);
				}
			}
		} finally {
			if (logReader !== undefined) closeSync(logReader);
			closeSync(logWriter);
		}
	} finally {
		// After spawn only the worker owns its code snapshot, even if the
		// client detaches or loses its output stream before it sees a ticket.
		if (!spawned) rmSync(snapshot, { recursive: true, force: true });
	}
}
