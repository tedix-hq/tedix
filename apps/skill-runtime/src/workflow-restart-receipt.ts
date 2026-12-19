import type { DbClient } from "@tedix/db/client";
import {
	compareAndSetSkillRunPendingReceipt,
	insertSkillRunRestartReceipt,
} from "@tedix/db/queries/skill-runtime-fences/guarded-writes";
import { isSkillRunWorkflowRetired } from "@tedix/db/queries/skill-runtime-fences/predicates";
import { findAcceptedSkillRunRestartReceipt } from "@tedix/db/queries/skill-runtime-fences/restart-retirement";
import { getRuntimeArtifactInlineContent } from "@tedix/db/queries/skill-runtime-store/artifacts";
import { skillRuntimeDb } from "./db";
import { encodeWorkflowArtifactPathSegment } from "./workflow-path";

type WorkflowRestartStepType = "do" | "sleep" | "waitForEvent";

export interface WorkflowRestartFrom {
	name: string;
	count?: number;
	type?: WorkflowRestartStepType;
}

type WorkflowRestartReceiptStatus =
	| "pending"
	| "accepted"
	| "unknown"
	| "rejected";

export interface WorkflowRestartRequest {
	from: WorkflowRestartFrom | null;
}

export interface WorkflowRestartReceipt {
	restartId: string;
	request: WorkflowRestartRequest;
	status: WorkflowRestartReceiptStatus;
	executionEpoch?: number;
	updatedAt: string;
	resolution?: {
		action: "operator_abort";
		reason: string;
		resolvedAt: string;
	};
}

export class WorkflowRestartConflictError extends Error {
	readonly code = "WORKFLOW_RESTART_CONFLICT";

	constructor(
		message: string,
		readonly receiptStatus?: WorkflowRestartReceiptStatus,
	) {
		super(message);
		this.name = "WorkflowRestartConflictError";
	}
}

type WorkflowRestartClaim =
	| {
			deduplicated: false;
			path: string;
			receipt: WorkflowRestartReceipt & { status: "pending" };
			pendingContent: string;
	  }
	| {
			deduplicated: true;
			path: string;
			receipt:
				| (WorkflowRestartReceipt & {
						status: "accepted";
						executionEpoch: number;
				  })
				| (WorkflowRestartReceipt & { status: "rejected" });
	  };

type WorkflowRestartFinalization =
	| { status: "accepted"; executionEpoch: number }
	| { status: "unknown"; executionEpoch?: number }
	| { status: "rejected"; executionEpoch?: number };

interface LocatedWorkflowRestartReceipt {
	path: string;
	content: string;
	receipt: WorkflowRestartReceipt;
}

export function workflowRestartReceiptPath(restartId: string): string {
	let encodedRestartId: string;
	try {
		encodedRestartId = encodeWorkflowArtifactPathSegment(restartId);
	} catch {
		throw new WorkflowRestartConflictError(
			"restartId is invalid or too large after URI encoding",
		);
	}
	return `controls/restarts/${encodedRestartId}.json`;
}

export function normalizeWorkflowRestartFrom(
	from: WorkflowRestartFrom | null | undefined,
): WorkflowRestartFrom | null {
	if (!from) return null;
	return {
		name: from.name,
		...(from.count !== undefined ? { count: from.count } : {}),
		...(from.type !== undefined ? { type: from.type } : {}),
	};
}

export function workflowRestartRequestMatches(
	left: WorkflowRestartRequest,
	right: WorkflowRestartRequest,
): boolean {
	// `normalizeWorkflowRestartFrom` gives the fixed-shape restart coordinate a canonical key
	// order, so JSON equality remains exact without accepting partial matches.
	return JSON.stringify(left) === JSON.stringify(right);
}

export function parseWorkflowRestartReceipt(
	content: string | null | undefined,
): WorkflowRestartReceipt | null {
	if (!content) return null;
	try {
		const value = JSON.parse(content) as Partial<WorkflowRestartReceipt>;
		if (
			typeof value.restartId !== "string" ||
			!value.request ||
			!("from" in value.request) ||
			!(["pending", "accepted", "unknown", "rejected"] as const).includes(
				value.status as WorkflowRestartReceiptStatus,
			) ||
			typeof value.updatedAt !== "string"
		) {
			return null;
		}
		if (
			value.status === "accepted" &&
			(!Number.isInteger(value.executionEpoch) ||
				(value.executionEpoch as number) < 0)
		) {
			return null;
		}
		return value as WorkflowRestartReceipt;
	} catch {
		return null;
	}
}

/** Bind the next epoch to the pending receipt before reserving the run row. */
export async function bindWorkflowRestartExecutionEpoch(input: {
	db: D1Database | DbClient;
	runId: string;
	path: string;
	pendingContent: string;
	executionEpoch: number;
}): Promise<string> {
	const pending = parseWorkflowRestartReceipt(input.pendingContent);
	if (pending?.status !== "pending") {
		throw new WorkflowRestartConflictError(
			"workflow restart epoch can only be bound to a pending receipt",
		);
	}
	const content = JSON.stringify({
		...pending,
		executionEpoch: input.executionEpoch,
		updatedAt: new Date().toISOString(),
	} satisfies WorkflowRestartReceipt);
	const updated = await compareAndSetSkillRunPendingReceipt(
		skillRuntimeDb(input.db),
		{
			runId: input.runId,
			path: input.path,
			content,
			expectedContent: input.pendingContent,
		},
	);
	if (updated) return content;
	throw new WorkflowRestartConflictError(
		"workflow restart receipt changed before its execution epoch could be bound",
		"pending",
	);
}

export async function findWorkflowRestartReceipt(input: {
	db: DbClient;
	runId: string;
	executionEpoch: number;
	restartCommandId?: string | null;
}): Promise<LocatedWorkflowRestartReceipt | null> {
	if (input.restartCommandId) {
		const path = workflowRestartReceiptPath(input.restartCommandId);
		const row = await getRuntimeArtifactInlineContent(
			input.db,
			input.runId,
			path,
		);
		const receipt = parseWorkflowRestartReceipt(row?.content_inline);
		if (
			!receipt ||
			receipt.restartId !== input.restartCommandId ||
			receipt.executionEpoch !== input.executionEpoch ||
			!row?.content_inline
		) {
			return null;
		}
		return { path, content: row.content_inline, receipt };
	}

	const row = await findAcceptedSkillRunRestartReceipt(
		input.db,
		input.runId,
		input.executionEpoch,
	);
	const receipt = parseWorkflowRestartReceipt(row?.content_inline);
	return row?.content_inline && receipt?.status === "accepted"
		? { path: row.path, content: row.content_inline, receipt }
		: null;
}

/**
 * Resolve the active accepted receipt. If the Worker crashed after native
 * restart acceptance but before finalization, epoch start evidence promotes
 * the exact run-reserved pending/unknown command to accepted.
 */
export async function resolveAcceptedWorkflowRestart(input: {
	db: D1Database | DbClient;
	runId: string;
	executionEpoch: number;
	restartCommandId?: string | null;
	executionEpochStarted: boolean;
}): Promise<WorkflowRestartReceipt | null> {
	const lookup = { ...input, db: skillRuntimeDb(input.db) };
	const located = await findWorkflowRestartReceipt(lookup);
	if (!located) return null;
	if (located.receipt.status === "accepted") return located.receipt;
	if (
		!input.restartCommandId ||
		!input.executionEpochStarted ||
		(located.receipt.status !== "pending" &&
			located.receipt.status !== "unknown")
	) {
		return null;
	}

	const accepted: WorkflowRestartReceipt = {
		...located.receipt,
		status: "accepted",
		executionEpoch: input.executionEpoch,
		updatedAt: new Date().toISOString(),
	};
	const content = JSON.stringify(accepted);
	const updated = await compareAndSetSkillRunPendingReceipt(lookup.db, {
		runId: input.runId,
		path: located.path,
		content,
		expectedContent: located.content,
		outcome: "success",
	});
	if (updated) return accepted;

	const raced = await findWorkflowRestartReceipt(lookup);
	return raced?.receipt.status === "accepted" ? raced.receipt : null;
}

/**
 * Atomically reserve a caller-provided restart command before invoking the
 * Workflows engine. A repeated accepted (or definitively rejected) command is
 * returned as a terminal deduplicated receipt; ambiguous delivery is never
 * guessed or retried.
 */
export async function claimWorkflowRestart(input: {
	db: D1Database | DbClient;
	runId: string;
	restartId: string;
	from?: WorkflowRestartFrom | null;
}): Promise<WorkflowRestartClaim> {
	const path = workflowRestartReceiptPath(input.restartId);
	const request: WorkflowRestartRequest = {
		from: normalizeWorkflowRestartFrom(input.from),
	};
	const receipt: WorkflowRestartReceipt & { status: "pending" } = {
		restartId: input.restartId,
		request,
		status: "pending",
		updatedAt: new Date().toISOString(),
	};
	const content = JSON.stringify(receipt);
	const db = skillRuntimeDb(input.db);
	const inserted = await insertSkillRunRestartReceipt(db, {
		id: crypto.randomUUID(),
		runId: input.runId,
		path,
		content,
		createdAt: receipt.updatedAt,
	});
	if (inserted) {
		return { deduplicated: false, path, receipt, pendingContent: content };
	}
	if (await isSkillRunWorkflowRetired(db, input.runId)) {
		throw new WorkflowRestartConflictError(
			"this Workflow instance is permanently retired; start a new run with a new runId/idempotencyKey instead of restarting it",
			"rejected",
		);
	}

	const existing = await getRuntimeArtifactInlineContent(db, input.runId, path);
	const prior = parseWorkflowRestartReceipt(existing?.content_inline);
	if (!prior || prior.restartId !== input.restartId) {
		throw new WorkflowRestartConflictError(
			`restart ${input.restartId} cannot be claimed while another restart intent is open or the run is unavailable; inspect the run before taking another action`,
		);
	}
	if (!workflowRestartRequestMatches(prior.request, request)) {
		throw new WorkflowRestartConflictError(
			`restart ${input.restartId} was already claimed with a different from request`,
			prior.status,
		);
	}
	if (prior.status === "pending" || prior.status === "unknown") {
		throw new WorkflowRestartConflictError(
			`restart ${input.restartId} has an ambiguous or in-flight delivery; inspect the run before taking another action`,
			prior.status,
		);
	}
	if (prior.status === "accepted") {
		return {
			deduplicated: true,
			path,
			receipt: prior as WorkflowRestartReceipt & {
				status: "accepted";
				executionEpoch: number;
			},
		};
	}
	return {
		deduplicated: true,
		path,
		receipt: prior as WorkflowRestartReceipt & { status: "rejected" },
	};
}

/** Persist the definitive or ambiguous outcome of one reserved restart. */
export async function finalizeWorkflowRestart(input: {
	db: D1Database | DbClient;
	runId: string;
	path: string;
	restartId: string;
	from?: WorkflowRestartFrom | null;
	pendingContent: string;
	result: WorkflowRestartFinalization;
}): Promise<void> {
	const receipt: WorkflowRestartReceipt = {
		restartId: input.restartId,
		request: { from: normalizeWorkflowRestartFrom(input.from) },
		status: input.result.status,
		...(input.result.executionEpoch !== undefined
			? { executionEpoch: input.result.executionEpoch }
			: {}),
		updatedAt: new Date().toISOString(),
	};
	const content = JSON.stringify(receipt);
	const outcome =
		input.result.status === "accepted"
			? "success"
			: input.result.status === "rejected"
				? "failure"
				: "pending";
	const db = skillRuntimeDb(input.db);
	const updated = await compareAndSetSkillRunPendingReceipt(db, {
		runId: input.runId,
		path: input.path,
		content,
		expectedContent: input.pendingContent,
		outcome,
	});
	if (!updated) {
		const existing = await getRuntimeArtifactInlineContent(
			db,
			input.runId,
			input.path,
		);
		const prior = parseWorkflowRestartReceipt(existing?.content_inline);
		if (
			prior?.restartId === input.restartId &&
			prior.status === input.result.status &&
			prior.executionEpoch === input.result.executionEpoch &&
			workflowRestartRequestMatches(prior.request, receipt.request)
		) {
			return;
		}
		throw new WorkflowRestartConflictError(
			`restart ${input.restartId} receipt changed while the outcome was being finalized`,
		);
	}
}
