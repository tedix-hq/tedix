import { join } from "node:path";
import { recordDispatcherCompletion } from "./dispatcher-health-record";
import { CliReadError } from "./hooks/cli-json-read";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import type { SettlementHost } from "./runner-settlement-host";

/** Completion this Attempt can never obtain, however often it asks. */
class CompletionRefusedError extends Error {}

export async function completeWork(
	host: SettlementHost,
	receipt: Receipt,
	recovered: boolean,
) {
	if (receipt.phase !== "settled" || receipt.outcome !== "succeeded") return;
	if (receipt.laneResult?.outcome === "review_verdict") {
		// The verdict settles a Check; a pending completion would keep it
		// counted as a finishing task forever.
		if (receipt.completionPending) {
			receipt.completionPending = false;
			host.save(
				host.path({ id: receipt.itemId, version: receipt.version }),
				receipt,
			);
		}
		return;
	}
	if (
		receipt.laneResult?.outcome !== "completed" &&
		receipt.laneResult?.outcome !== "already_satisfied"
	) {
		receipt.completionPending = false;
		receipt.completionError =
			receipt.laneResult?.outcome === "landed_unverified"
				? receipt.laneResult.unverified
				: "The result did not declare the full accepted outcome completed; verification is required.";
		host.log("completion-retained", receipt.itemId, receipt.completionError);
		host.save(
			host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
		return;
	}
	const reconcile =
		recovered ||
		receipt.completionPending === true ||
		(receipt.completionRetries ?? 0) >= 5;
	receipt.completionPending = true;
	receipt.completionRetries = (receipt.completionRetries ?? 0) + 1;
	receipt.completionRetryAt =
		Date.now() + (receipt.completionRetries >= 5 ? 15 * 60_000 : 60_000);
	host.save(
		host.path({ id: receipt.itemId, version: receipt.version }),
		receipt,
	);
	try {
		if (!receipt.session || !receipt.executorKey || !receipt.attemptId)
			throw new CompletionRefusedError(
				"Completion retained: original executor identity is missing",
			);
		if (reconcile) {
			const { workItem } = await host.call<{
				workItem: DispatchItem & { completedAt?: string | null };
			}>(
				["work", "get", receipt.itemId, "--input", '{"detail":"full"}'],
				receipt.session,
				receipt.executorKey,
			);
			if (!workItem || workItem.id !== receipt.itemId)
				throw new Error("Completion reconciliation could not read its Work");
			if (["completed", "cancelled"].includes(workItem.disposition)) {
				receipt.completionPending = false;
				if (workItem.disposition === "completed" && workItem.completedAt)
					recordDispatcherCompletion(
						host.directory,
						receipt.itemId,
						workItem.completedAt,
					);
				host.log("completion-observed", receipt.itemId, workItem.disposition);
			} else {
				if (workItem.version !== receipt.version)
					throw new CompletionRefusedError(
						"Completion retained: Work revision changed",
					);
				const history = await host.call<{ data: WorkAttempt[] }>(
					["work", "attempts", receipt.itemId, "--input", '{"limit":1}'],
					receipt.session,
					receipt.executorKey,
				);
				const latest = history.data?.[0];
				if (
					!latest ||
					latest.id !== receipt.attemptId ||
					latest.externalSessionKey !== receipt.session ||
					latest.outcome !== "succeeded"
				) {
					const message =
						"Completion retained: original succeeded Attempt is no longer latest";
					// A newer Attempt stays newer; an unread or lagging outcome
					// may still show this one succeeded.
					throw latest &&
						(latest.id !== receipt.attemptId ||
							latest.externalSessionKey !== receipt.session)
						? new CompletionRefusedError(message)
						: new Error(message);
				}
			}
		}
		if (receipt.completionPending) {
			const completed = await host
				.call<{
					id: string;
					disposition: string;
					completedAt?: string | null;
				}>(
					["work", "complete", receipt.itemId],
					receipt.session,
					receipt.executorKey,
				)
				.catch((error: unknown) => {
					throw error instanceof CliReadError &&
						(error.code === "FORBIDDEN" ||
							error.status === 403 ||
							/\bFORBIDDEN:/.test(error.message))
						? new CompletionRefusedError(error.message)
						: error;
				});
			if (
				completed?.id === receipt.itemId &&
				completed.disposition === "completed" &&
				completed.completedAt
			)
				recordDispatcherCompletion(
					host.directory,
					receipt.itemId,
					completed.completedAt,
				);
			host.log("completed", receipt.itemId, "Work completion confirmed");
		}
		receipt.completionPending = false;
		delete receipt.completionError;
	} catch (error) {
		receipt.completionError = String(error).slice(0, 600);
		// The same Attempt is refused again on every retry; its owner,
		// steward or a new Work revision decides what happens next.
		if (error instanceof CompletionRefusedError)
			receipt.completionPending = false;
		host.log("completion-retained", receipt.itemId, receipt.completionError);
	}
	host.save(
		join(host.directory, `${receipt.itemId}-${receipt.version}.json`),
		receipt,
	);
}
