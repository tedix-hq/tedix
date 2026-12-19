import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";

/** Never reinterpret existing execution authority when delivery and runtime IDs differ. */
export async function inspectWorkstationDispatchAdmission(
	context: BaseContext,
	input: {
		organizationId: string;
		workItemId: string;
		targetTediId: string;
		runtimeRunId: string;
		now: string;
	},
): Promise<boolean> {
	const page = await listWorkItemAttempts(context.db, {
		orgId: input.organizationId,
		workItemId: input.workItemId,
		limit: 100,
	});
	const active = page.data.filter((attempt) => {
		if (
			!["queued", "running", "waiting", "retrying"].includes(
				attempt.runtimeState,
			)
		)
			return false;
		// A missing/malformed expiry is ambiguous authority, not an absent Attempt.
		// startWorkItemAttempt can reuse legacy null-expiry rows; never skip their fence.
		const expiry =
			attempt.expiresAt === null ? NaN : Date.parse(attempt.expiresAt);
		return !Number.isFinite(expiry) || expiry > Date.parse(input.now);
	});
	if (active.length === 0) return false;
	const attempt = active[0]!;
	if (
		active.length !== 1 ||
		attempt.expiresAt === null ||
		!Number.isFinite(Date.parse(attempt.expiresAt)) ||
		attempt.admissionId === null ||
		attempt.orgId !== input.organizationId ||
		attempt.workItemId !== input.workItemId ||
		attempt.executorType !== "tedi" ||
		attempt.executorId !== input.targetTediId ||
		attempt.runId !== input.runtimeRunId ||
		attempt.runtimeState !== "running"
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Workstation dispatch requires the exact admitted runtime run and tedi executor",
		);
	}
	return true;
}
