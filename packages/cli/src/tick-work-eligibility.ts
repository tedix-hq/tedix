import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { agentTraits } from "./agent-traits";
import { assignedExecutor } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { OWNER_HOLD } from "./lane-dispatch-requests";
import {
	dispatchSkip,
	liveDispatchSkip,
	OUTSIDE_RUNNER_PROJECT,
} from "./lane-dispatch-skips";
import type { Receipt } from "./lane-receipts";
import type { LocalExecutor } from "./lane-routing";
import type {
	DeferAdmissionRead,
	ObserveAdmissionSkip,
	TickAdmissionHost,
} from "./tick-admission-host";

export async function checkWorkEligibility(
	host: TickAdmissionHost,
	item: DispatchItem,
	retained: Receipt[],
	recheckRound: boolean,
	observeSkip: ObserveAdmissionSkip,
	deferItemRead: DeferAdmissionRead,
): Promise<
	{ assigned: ReturnType<typeof assignedExecutor> } | "recheck" | undefined
> {
	let reason =
		host.needsProjectFolder(item) ??
		host.leftToProjectRunner(item) ??
		(await host.pollRevisionSkip(item)) ??
		liveDispatchSkip(item, []);
	let current = item;
	// The owner's answer arrives as a comment, which only the per-item
	// read shows; an unanswered item is read again after the window.
	// A delegation found once stands for this revision: preparation
	// reads the comments again before any admission.
	const heldKey = `delegation:${item.id}:${item.version}`;
	if (reason?.startsWith(OWNER_HOLD) && host.delegated.has(heldKey))
		reason = undefined;
	if (
		reason?.startsWith(OWNER_HOLD) &&
		item.accountableOwnerType === "user" &&
		item.accountableOwnerId &&
		Date.now() >= (host.recheckAfter.get(heldKey) ?? 0)
	) {
		if (!recheckRound) return "recheck";
		const detail = await host
			.call<{
				workItem: DispatchItem;
				comments: WorkItemComment[];
			}>([
				"work",
				"get",
				item.id,
				"--input",
				'{"detail":"full","view":"comments"}',
			])
			.catch((error) => {
				host.holdRecheck(heldKey);
				deferItemRead(
					item,
					"delegation-read-deferred",
					error,
					host.recheckAfter.get(heldKey),
				);
			});
		if (!detail) return;
		current = { ...item, ...detail.workItem };
		reason = dispatchSkip(
			current,
			detail.comments ?? [],
			host.options.executor,
			host.isCoordinated,
			await host.availableRepository(current),
			host.options.project,
		);
		if (reason) host.holdRecheck(heldKey);
		else {
			host.recheckAfter.delete(heldKey);
			if (host.delegated.size > 2048) host.delegated.clear();
			host.delegated.add(heldKey);
		}
	}
	const assigned = assignedExecutor(item);
	const assignedTraits =
		typeof assigned === "string" ? agentTraits(assigned) : undefined;
	if (!reason && assignedTraits?.requiresSandboxStatusCheck) {
		const status = await host.devinStatus();
		if (!status.available) {
			observeSkip(item, status.reason);
			host.logSkipped(item, status.reason);
			return;
		}
	}
	if (
		!reason &&
		typeof assigned === "string" &&
		assignedTraits?.requiresPreDispatchAvailabilityCheck &&
		!host.availability[assigned as LocalExecutor]?.available
	) {
		const detail =
			host.availability[assigned as LocalExecutor]?.reason ??
			`${assigned} is unavailable`;
		observeSkip(item, detail);
		host.logSkipped(item, detail);
		return;
	}
	if (reason) {
		observeSkip(current, reason);
		if (reason !== OUTSIDE_RUNNER_PROJECT) host.logSkipped(current, reason);
		await host.requestDelegation(current, reason);
		return;
	}
	if (
		retained.some(
			(row) =>
				row.itemId === item.id &&
				row.laneResult?.outcome === "already_satisfied" &&
				(row.pendingCommitProof !== undefined || row.completionPending),
		)
	) {
		const reason = "Existing outcome proof or completion remains retained";
		observeSkip(item, reason);
		host.logSkipped(item, reason);
		return;
	}
	const waits = retained.filter(
		(row) =>
			row.itemId === item.id &&
			row.laneResult?.outcome === "waiting_on_user" &&
			!row.waitResponseId &&
			row.waitReleasedAt === undefined,
	);
	if (waits.length && !(await host.releaseWaits(waits, item.version))) {
		const reason =
			"Existing Interaction has no verified resolving human response";
		observeSkip(item, reason);
		host.log("waiting-on-user", item.id, reason);
		return;
	}
	return { assigned };
}
