import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { alive } from "./lane-processes";
import type { Receipt } from "./lane-receipts";
import {
	type RunCheckoutCleanup,
	runDirectories,
	runReferences,
} from "./lane-run-checkout-cleanup";
import type { RunSizes } from "./lane-run-sizes";
import { RUN_CHECKOUT_NAME } from "./lane-worktree";
import type { RunnerLog } from "./runner-log";
import { StorageBlocks } from "./storage-blocks";

/**
 * Keeps `runs/` under the configured cap by evicting removable checkouts,
 * settled ones oldest first and those a retry may reuse last. Runs a
 * receipt still protects, live process groups and
 * checkouts with unpushed commits count toward the total. Protected
 * checkouts can keep usage above the cap until they are safe to remove.
 */
export async function enforceCheckoutCap({
	directory,
	cap,
	retained,
	blockers,
	changed,
	checkout,
	sizes,
	stopping,
	trackCleanup,
	log,
}: {
	directory: string;
	cap: number;
	retained: Receipt[];
	blockers: ReadonlyMap<string, string>;
	changed: ReadonlySet<string>;
	checkout: RunCheckoutCleanup;
	sizes: RunSizes;
	stopping: () => boolean;
	trackCleanup: (itemId: string, cleanup: () => Promise<void>) => Promise<void>;
	log: RunnerLog["log"];
}) {
	const runs = join(directory, "runs");
	const names = runDirectories(runs);
	if (!names.length) return;
	const { referenced, receipted } = runReferences(retained);
	const receiptFor = new Map<string, Receipt>();
	for (const row of retained) {
		if (!row.repo || !basename(row.repo).startsWith("repo")) continue;
		const run = resolve(dirname(row.repo));
		if (dirname(run) !== resolve(runs)) continue;
		const name = basename(run);
		const existing = receiptFor.get(name);
		if (!existing || row.version > existing.version) receiptFor.set(name, row);
	}
	let total = 0;
	const candidates: Array<{
		name: string;
		run: string;
		path: string;
		itemId: string;
		at: number;
		size: number;
		/** A retry may reuse it; evicted only after every settled folder. */
		retry: boolean;
		remove: (refused: (reason: string) => void) => Promise<void>;
	}> = [];
	const held = new Map<string, { itemId: string; reason: string }>();
	const hold = (name: string, itemId: string, reason: string) =>
		held.set(name, { itemId, reason });
	// Share the allocation scan across run folders.
	const seen = new StorageBlocks();
	const holdsWork = (itemId: string) => checkout.hasActiveRun(itemId);
	for (const name of names) {
		if (stopping()) return;
		const run = join(runs, name);
		const row = receiptFor.get(name);
		let at: number;
		let size: number;
		try {
			at = statSync(run).mtimeMs;
			size = await sizes.measure(name, run, at, row, seen, holdsWork);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT")
				log("run-size-deferred", name.slice(0, 36), String(error));
			continue;
		}
		// A terminal cleanup can archive this folder during measurement.
		if (!existsSync(run)) continue;
		total += size;
		const itemId = name.slice(0, 36);
		if (blockers.has(itemId)) {
			hold(name, itemId, "protected: receipt needs repair");
			continue;
		}
		if (row) {
			if (!checkout.checkoutCleanupReady(row, true)) {
				hold(
					name,
					itemId,
					`protected: phase ${row.phase}${row.pid && alive(row.pid) ? ", process alive" : ""}${row.pendingCommitProof !== undefined ? ", proof pending" : ""}${row.admissionState === "unknown" ? ", admission unknown" : ""}`,
				);
			} else
				candidates.push({
					name,
					run,
					path: row.repo!,
					itemId: row.itemId,
					at,
					size,
					retry: !checkout.checkoutCleanupReady(row),
					// Earlier tries of this revision left sibling checkouts no
					// receipt names; under the cap they are evicted the same way.
					remove: async (refused) => {
						await checkout.cleanupWorktree(row, { retained: true, refused });
						if (!existsSync(run)) return;
						await checkout.cleanupUnreferencedCheckouts(
							run,
							row.itemId,
							referenced,
							true,
							refused,
						);
						if (!checkout.hasActiveRun(row.itemId))
							checkout.archiveEmptiedRun(run, row.itemId);
					},
				});
		} else if (!checkout.orphanRun(name, itemId, run, receipted, referenced)) {
			// A receipt that names no checkout here (a held or failed
			// admission drops `repo`) never reuses the checkouts left in the
			// folder, so under the cap they are evicted like retry siblings.
			const stray =
				receipted.has(name) &&
				!checkout.hasActiveTask(itemId) &&
				!referenced.some(
					(repo) =>
						repo === resolve(run) || repo.startsWith(resolve(run) + sep),
				) &&
				readdirSync(run).some((entry) => RUN_CHECKOUT_NAME.test(entry));
			if (!stray)
				hold(name, itemId, "protected: a live run or receipt refers to it");
			else
				candidates.push({
					name,
					run,
					// The run folder, not the checkout: the removal books each
					// checkout's own eviction backoff.
					path: run,
					itemId,
					at,
					size,
					retry: false,
					remove: async (refused) => {
						await checkout.cleanupUnreferencedCheckouts(
							run,
							itemId,
							referenced,
							true,
							refused,
						);
						if (!checkout.hasActiveRun(itemId))
							checkout.archiveEmptiedRun(run, itemId);
					},
				});
		} else {
			candidates.push({
				name,
				run,
				path: run,
				itemId,
				at,
				size,
				retry: false,
				remove: (refused) =>
					checkout.cleanupOrphanRun(run, itemId, true, refused),
			});
		}
	}
	if (total <= cap) return;
	const retries = candidates.filter((candidate) => candidate.retry).length;
	log(
		"checkout-cap",
		undefined,
		`runs/ holds ${(total / 1024 ** 3).toFixed(1)} GB, above the ${(cap / 1024 ** 3).toFixed(1)} GB retained-checkout cap; ${candidates.length} of ${names.length} run folders may be evicted, settled ones oldest first, then the ${retries} a retry may reuse`,
	);
	candidates.sort((a, b) => Number(a.retry) - Number(b.retry) || a.at - b.at);
	for (const candidate of candidates) {
		if (stopping() || total <= cap) break;
		if (
			checkout.hasActiveTask(candidate.itemId) ||
			changed.has(candidate.itemId)
		)
			continue;
		// An eviction that was refused is not tried again until its backoff
		// ends. The backoff is its own: the ordinary cleanup above visits the
		// same checkout first on every sweep, and sharing one booking meant
		// a checkout it had refused was never offered for eviction at all.
		const eviction = `evict:${candidate.path}`;
		if (!checkout.cleanupDue(eviction)) {
			const lastRefusal = checkout.lastRefusal(candidate.path);
			hold(
				candidate.name,
				candidate.itemId,
				`waiting for its retry backoff${lastRefusal !== undefined ? `; last refused: ${lastRefusal}` : ""}`,
			);
			continue;
		}
		try {
			await trackCleanup(candidate.itemId, () =>
				candidate.remove((reason) =>
					hold(candidate.name, candidate.itemId, `refused: ${reason}`),
				),
			);
		} catch (error) {
			hold(candidate.name, candidate.itemId, `failed: ${String(error)}`);
			log("cleanup-deferred", candidate.itemId, String(error));
			continue;
		}
		if (existsSync(candidate.run) && !held.has(candidate.name))
			hold(
				candidate.name,
				candidate.itemId,
				"refused: it still has a checkout inside",
			);
		if (!existsSync(candidate.run)) {
			checkout.clearRetry(eviction);
			// The removed folder may have been the first member the shared
			// measurement credited with a clone family's blocks; the cached
			// sizes of the survivors no longer add up, so measure again.
			sizes.clear();
			total -= candidate.size;
			log(
				"checkout-evicted",
				candidate.itemId,
				`${candidate.run} released ${(candidate.size / 1024 ** 3).toFixed(1)} GB; ${(total / 1024 ** 3).toFixed(1)} GB retained`,
			);
		}
	}
	if (total > cap) {
		for (const candidate of candidates)
			if (existsSync(candidate.run) && !held.has(candidate.name))
				hold(
					candidate.name,
					candidate.itemId,
					"not reached before the cap was met",
				);
		for (const [name, { itemId, reason }] of held)
			log("checkout-held", itemId, `${name}: ${reason}`);
		log(
			"checkout-cap-held",
			undefined,
			`${(total / 1024 ** 3).toFixed(1)} GB still retained: ${candidates.filter((candidate) => existsSync(candidate.run)).length} removable run folders refused removal or wait for their next try and ${names.length - candidates.length} are running, awaiting proof or protected; each folder's reason is in the checkout-held lines above`,
		);
	}
}
