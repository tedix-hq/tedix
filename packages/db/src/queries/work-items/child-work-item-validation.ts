import {
	LaneExecutionPolicySchema,
	WORK_DELEGATION_DEFAULTS,
} from "@tedix/api-contract/schemas/lane-execution";
import {
	TaskContractTermsSchema,
	type TaskContractTerms,
} from "@tedix/api-contract/schemas/task-contract-terms";
import type { CreateWorkItemInput } from "@tedix/api-contract/schemas/work-item-input";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { assertChildTaskContract } from "@tedix/api-contract/utils/task-contract-terms";
import type { WorkAttempt } from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";
import { WorkControlError } from "./factory-validation";

/** A lane may configure more, but a delegation tree never exceeds this many descendants. */
const MAX_DELEGATED_DESCENDANTS = 12;

export function requireParentAdmissionId(
	parent: WorkItem,
	attempt: Pick<WorkAttempt, "admissionId">,
) {
	if (
		parent.disposition !== "accepted" ||
		!parent.acceptanceContract ||
		!attempt.admissionId
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Child Work requires an admitted parent Attempt",
		);
	return attempt.admissionId;
}

export function validateChildTaskContract(
	parentContract: TaskContractTerms | null,
	terms: CreateWorkItemInput["taskContract"],
	now: string,
) {
	if (!parentContract)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Parent has no admitted task contract",
		);
	const parsedContract = TaskContractTermsSchema.safeParse(terms);
	if (!parsedContract.success)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"task_contract_required: Child Work requires complete taskContract terms",
		);
	const childContract = parsedContract.data;
	try {
		assertChildTaskContract(parentContract, childContract);
	} catch (error) {
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			error instanceof Error ? error.message : "Invalid child task contract",
		);
	}
	if (Date.parse(childContract.deadline) <= Date.parse(now))
		throw new WorkControlError("NOT_ELIGIBLE", "Task deadline elapsed");
	return { parentContract, childContract };
}

export function validateChildDelegation(
	parent: WorkItem,
	ancestors: WorkItem[],
	input: CreateWorkItemInput,
) {
	const root = ancestors.at(-1)!;
	const lane =
		parent.metadata?.laneExecution === undefined
			? undefined
			: LaneExecutionPolicySchema.parse({
					...(parent.metadata?.laneExecution as object),
					delegationDepth: parent.delegationDepth,
					maxAttempts: parent.maxAttempts,
				});
	const rootLane = root.metadata?.laneExecution as
		| {
				maxDelegationDepth?: number;
				maxDescendants?: number;
				approvalMode?: ApprovalMode;
		  }
		| undefined;
	const maxDepth =
		rootLane?.maxDelegationDepth ?? WORK_DELEGATION_DEFAULTS.maxDelegationDepth;
	const maxDescendants = Math.min(
		rootLane?.maxDescendants ?? WORK_DELEGATION_DEFAULTS.maxDescendants,
		lane?.maxDescendants ?? WORK_DELEGATION_DEFAULTS.maxDescendants,
		MAX_DELEGATED_DESCENDANTS,
	);
	if (
		ancestors.length > Math.min(maxDepth, lane?.maxDelegationDepth ?? maxDepth)
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Work delegation depth exhausted",
		);
	if (
		input.requiredCapabilities.some(
			(c) => !parent.requiredCapabilities.includes(c),
		) ||
		input.requiredAuthorities.some(
			(c) => !parent.requiredAuthorities.includes(c),
		) ||
		(input.projectId && input.projectId !== parent.projectId) ||
		(input.accountableOwnerId &&
			input.accountableOwnerId !== parent.accountableOwnerId) ||
		(input.accountableOwnerType &&
			input.accountableOwnerType !== parent.accountableOwnerType)
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Child Work cannot exceed its parent's risk, capabilities, authorities or ownership",
		);
	return { root, lane, rootLane, maxDescendants };
}

/** SQLite names the column in the message; Postgres (23502) reports it on the error or a wrapped cause. */
function isTitleNotNullViolation(error: unknown) {
	for (let depth = 0, current = error; current && depth < 5; depth++) {
		const { message, code, column, column_name, cause } = current as {
			message?: unknown;
			code?: unknown;
			column?: unknown;
			column_name?: unknown;
			cause?: unknown;
		};
		const text =
			typeof message === "string"
				? message
				: current instanceof Error
					? ""
					: String(current);
		if (
			/NOT NULL constraint failed:[^\n]*\btitle\b/i.test(text) ||
			/null value in column "title"\b[^\n]*violates not-null constraint/i.test(
				text,
			) ||
			(code === "23502" && (column === "title" || column_name === "title"))
		)
			return true;
		current = cause;
	}
	return false;
}

export function rethrowChildWorkItemInsertError(error: unknown): never {
	// The guarded title is NULL when the parent's grant or the descendant
	// budget changed between validation and this atomic batch.
	if (isTitleNotNullViolation(error))
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Parent delegation or descendant limits changed during creation",
		);
	throw error;
}
