import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fetchPushMain } from "./push-fetch";
import { readPushTicket } from "./push-ticket";

/** Pin the queue and its imports to one fetched main snapshot, keeping the lane's cwd. */
export async function runCurrentQueue(): Promise<number> {
	const git = (...args: string[]) => {
		const result = spawnSync("git", args, { encoding: "utf8" });
		if (result.status !== 0) throw new Error(result.stderr || "git failed");
		return result.stdout.trim();
	};
	const fetch = fetchPushMain();
	if (fetch.status !== 0)
		throw new Error(fetch.stderr || fetch.error?.message || "git fetch failed");
	const main = git("rev-parse", "origin/main");
	const candidate = process.argv.includes("--queue-candidate");
	const sha = candidate ? git("rev-parse", "HEAD") : main;
	if (candidate) {
		const ancestry = spawnSync("git", [
			"merge-base",
			"--is-ancestor",
			main,
			sha,
		]);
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
		const archive = spawnSync("git", ["archive", sha, "scripts"], {
			maxBuffer: 32 * 1024 * 1024,
		});
		if (archive.status !== 0)
			throw new Error("could not archive current queue");
		const unpack = spawnSync("tar", ["-xf", "-", "-C", snapshot], {
			input: archive.stdout,
		});
		if (unpack.status !== 0) throw new Error("could not unpack current queue");
		const detach = process.argv.includes("--detach");
		if (detach && !existsSync(join(snapshot, "scripts/dev/push-ticket.ts")))
			throw new Error("The fetched queue does not yet support --detach");
		console.log(
			`push: queue logic from ${candidate ? "committed candidate" : "origin/main"} ${sha.slice(0, 12)}.`,
		);
		const log = resolve(git("rev-parse", "--git-path", "tedix-push.log"));
		const temporaryLog = join(snapshot, "push.log");
		const fd = openSync(temporaryLog, "a+", 0o600);
		try {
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
					stdio: ["ignore", fd, fd],
					env: {
						...process.env,
						TEDIX_PUSH_QUEUE_SNAPSHOT: sha,
						TEDIX_PUSH_QUEUE_ARRIVAL: String(arrival),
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
			console.log(
				`push: follow this push at ${log}, or check with bun run push --status. Keep this session open until it prints its result: a push still queued when the session's Work Attempt ends is refused at Work authorization.`,
			);

			// The caller only follows output. A timeout can kill its process group
			// without killing the separate process that owns the queue ticket.
			const buffer = Buffer.alloc(64 * 1024);
			let offset = 0;
			for (;;) {
				const count = readSync(fd, buffer, 0, buffer.length, offset);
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
			closeSync(fd);
		}
	} finally {
		// After spawn only the worker owns its code snapshot, even if the
		// client detaches or loses its output stream before it sees a ticket.
		if (!spawned) rmSync(snapshot, { recursive: true, force: true });
	}
}
