import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { activeReceiptPath } from "./lane-receipt-archive";
import { recordDispatcherReliability } from "./dispatcher-health-record";
import { readLaneReceipts, trimSettledReceipt } from "./lane-receipt-io";
import type { Receipt } from "./lane-receipts";
import { hasRetryCheckout } from "./lane-retry-state";
import { requiredRepository } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { recordIndexedReceipt } from "./receipt-index";
import type { WorkRunner } from "./work-runner";

export function createLaneStorage(host: ReturnType<WorkRunner["storageHost"]>) {
	let repositorySources:
		| {
				expiresAt: number;
				byName: Promise<Map<string, string>>;
		  }
		| undefined;
	let reportedInvalidReceipts = new Set<string>();

	/** Refresh local registrations so a new source can unblock an unchanged Work revision. */
	function registeredSources(): Promise<Map<string, string>> {
		const now = Date.now();
		if (!repositorySources || repositorySources.expiresAt <= now) {
			const folders = [
				host.options.repo,
				...host.deps.sourceFolders(host.ownerEnv),
			];
			repositorySources = {
				expiresAt: now + 30_000,
				byName: Promise.all(
					[...new Set(folders)].map(async (folder) => ({
						folder,
						name: await host.deps.repository(folder).catch(() => undefined),
					})),
				).then((sources) => {
					const byName = new Map<string, string>();
					for (const { folder, name } of sources)
						if (name && !byName.has(name.toLowerCase()))
							byName.set(name.toLowerCase(), folder);
					return byName;
				}),
			};
		}
		return repositorySources.byName;
	}

	async function sourceFor(required: string) {
		return (await registeredSources()).get(required.toLowerCase());
	}

	async function availableRepository(item: DispatchItem) {
		const required = requiredRepository(item);
		return required && (await sourceFor(required)) ? required : undefined;
	}

	function path(item: Pick<DispatchItem, "id" | "version">) {
		return activeReceiptPath(host.directory, item.id, item.version);
	}

	function scanReceipts() {
		const scan = readLaneReceipts(host.directory, host.receipts);
		const blockers = new Map<string, string>();
		for (const { file, workItemIds, reason } of scan.invalid) {
			if (!reportedInvalidReceipts.has(file))
				host.log("receipt-blocked", workItemIds[0], reason);
			for (const id of workItemIds) blockers.set(id, reason);
		}
		reportedInvalidReceipts = new Set(scan.invalid.map((row) => row.file));
		return { receipts: scan.receipts, blockers };
	}

	function save(path: string, receipt: Receipt) {
		if (
			receipt.attemptId &&
			host.releasedAttempts.has(receipt.attemptId) &&
			host.releasedAttempts.get(receipt.attemptId) !== receipt
		)
			return;
		if (
			receipt.phase === "settled" ||
			receipt.phase === "failed" ||
			(receipt.phase === "deferred" && hasRetryCheckout(receipt))
		)
			receipt.retentionSettledAt ??= Date.now();
		else delete receipt.retentionSettledAt;
		let previouslyHeld = false;
		if (receipt.held && existsSync(path)) {
			try {
				previouslyHeld = JSON.parse(readFileSync(path, "utf8")).held === true;
			} catch {}
		}
		trimSettledReceipt(receipt as unknown as Record<string, unknown>);
		writeFileSync(`${path}.tmp`, JSON.stringify(receipt), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
		recordIndexedReceipt(path, receipt);
		host.maintenance.receiptChanged(receipt.itemId);
		if (receipt.held && !previouslyHeld)
			recordDispatcherReliability(host.directory, {
				id: `${receipt.itemId}:${receipt.version}`,
				runner: receipt.session?.split(":")[0] || host.options.executor,
				kind: "held",
				at: new Date().toISOString(),
			});
	}
	return {
		registeredSources,
		sourceFor,
		availableRepository,
		path,
		scanReceipts,
		save,
	};
}
