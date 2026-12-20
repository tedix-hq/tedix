import {
	assignedExecutor,
	requiredRepository,
} from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { MIN_FREE_DISK_BYTES } from "./lane-retention-disk";

/**
 * The owner revised the Work, or another runner moved it to another tool,
 * while this runner prepared it. Not an execution failure: the next poll
 * admits the new revision on whichever tool it is assigned to.
 */
export class WorkRevisedDuringPreparationError extends Error {
	constructor(prepared: number, current: unknown) {
		super(
			`Work revised from ${prepared} to ${String(current)} while this runner prepared it; the new revision is admitted next. No model turn launched`,
		);
	}
}

class WorkReassignedDuringPreparationError extends WorkRevisedDuringPreparationError {
	constructor(prepared: unknown, current: unknown) {
		super(0, 0);
		this.message = `Work moved from ${String(prepared)} to ${String(current)} while this runner prepared it; its assigned tool admits it next. No model turn launched`;
	}
}

/** A stopping runner hands prepared Work back instead of launching it. */
export class RunnerStoppingError extends Error {
	constructor() {
		super("The runner stopped during Work preparation. No model turn launched");
	}
}

export function assertPreparationStillCurrent(
	item: DispatchItem,
	current: DispatchItem | undefined,
	required: string | undefined,
) {
	if (current?.version !== item.version)
		throw new WorkRevisedDuringPreparationError(item.version, current?.version);
	// A reassignment can leave the Work version unchanged.
	if (
		assignedExecutor(current) !== assignedExecutor(item) ||
		current.executorType !== item.executorType
	)
		throw new WorkReassignedDuringPreparationError(
			assignedExecutor(item),
			assignedExecutor(current),
		);
	if (requiredRepository(current)?.toLowerCase() !== required?.toLowerCase())
		throw new Error("Work repository changed before admission");
}

export function admissionReassignmentError(item: DispatchItem, error: unknown) {
	const moved = /Work is assigned to ([\w-]+); the verified session/.exec(
		String(error),
	);
	if (moved)
		return new WorkReassignedDuringPreparationError(
			assignedExecutor(item),
			moved[1],
		);
}

export function diskHoldReason(freeBytes: number) {
	if (freeBytes < MIN_FREE_DISK_BYTES)
		return `At least ${MIN_FREE_DISK_BYTES / 1e9} GB of free disk space is required (${(freeBytes / 1e9).toFixed(1)} GB available); new runs are held`;
}

export function hasLiveAdmissionLease(expiresAt: number, now: number): boolean {
	return Number.isFinite(expiresAt) && expiresAt > now;
}
