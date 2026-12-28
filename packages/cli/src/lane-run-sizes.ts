import { isRecord } from "@tedix/api-contract/utils/is-record";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { alive } from "./lane-processes";
import type { Receipt } from "./lane-receipts";
import { LIVE_RUN_SIZE_MS } from "./lane-worktree";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";
import type { StorageBlocks } from "./storage-blocks";

export class RunSizes {
	/** Measured run directory sizes, kept across restarts in `run-sizes.state`. */
	private runSizes: Record<
		string,
		{ key: string; bytes: number; at: number; failed?: boolean }
	> = {};
	/** A removed folder may have been the one counted for shared blocks. */
	private stale = false;

	constructor(
		private readonly directory: string,
		private readonly directoryBytes: RunnerDeps["directoryBytes"],
		private readonly log: RunnerLog["log"],
	) {
		try {
			const sizes: unknown = JSON.parse(
				readFileSync(join(directory, "run-sizes.state"), "utf8"),
			);
			if (isRecord(sizes)) this.runSizes = sizes as typeof this.runSizes;
		} catch {}
	}

	/**
	 * Forgets one removed folder. The first folder of a clone family is counted
	 * for the blocks they share, so the other sizes may now add up to too
	 * little. Measuring them all again at once kept a core busy for as long as
	 * runs kept ending, so that waits for `refresh`.
	 */
	removed(name: string) {
		if (!this.runSizes[name]) return;
		delete this.runSizes[name];
		this.stale = true;
	}

	/** Starts a new measurement of every folder, at most hourly. */
	refresh() {
		if (!this.stale) return;
		const oldest = Math.min(
			...Object.values(this.runSizes).map(({ at }) => at),
		);
		if (Date.now() - oldest < LIVE_RUN_SIZE_MS) return;
		this.runSizes = {};
		this.stale = false;
	}

	/**
	 * A run directory's size. Measuring one reads every file of a checkout
	 * with its dependencies, and a runner with a hundred retained runs spent a
	 * whole core doing that on every sweep. A finished run is measured once and
	 * again only when its directory or receipt changes; a run in progress, or
	 * one whose measurement failed, at most hourly.
	 */
	async measure(
		name: string,
		run: string,
		mtimeMs: number,
		row: Receipt | undefined,
		seen: StorageBlocks,
		holdsWork: (itemId: string) => boolean,
	): Promise<number> {
		const itemId = name.slice(0, 36);
		const live = holdsWork(itemId) || (!!row?.pid && alive(row.pid));
		const key = [mtimeMs, row?.phase, row?.attemptId, row?.repo, live].join();
		const known = this.runSizes[name];
		if (
			known?.key === key &&
			(!(live || known.failed) || Date.now() - known.at < LIVE_RUN_SIZE_MS)
		)
			return known.bytes;
		try {
			const bytes = await this.directoryBytes(run, seen);
			this.runSizes[name] = { key, bytes, at: Date.now() };
			// A pass over many folders takes minutes; a restart keeps what it did.
			this.write();
			return bytes;
		} catch (error) {
			if (!existsSync(run)) return 0;
			// A directory too large to measure in time would otherwise cost a
			// full timed-out scan on every sweep. Its last known size stands in
			// until the next hourly try.
			this.runSizes[name] = {
				key,
				bytes: known?.bytes ?? 0,
				at: Date.now(),
				failed: true,
			};
			this.log("run-size-deferred", itemId, String(error));
			return this.runSizes[name].bytes;
		}
	}
	save(names: string[]) {
		const present = new Set(names);
		for (const name of Object.keys(this.runSizes))
			if (!present.has(name)) this.removed(name);
		this.write();
	}

	private write() {
		const path = join(this.directory, "run-sizes.state");
		writeFileSync(`${path}.tmp`, JSON.stringify(this.runSizes), {
			mode: 0o600,
		});
		renameSync(`${path}.tmp`, path);
	}
}
