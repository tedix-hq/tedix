import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	PoppyOperationOutcome,
	PoppyOperationResponse,
} from "@tedix/api-contract/schemas/personal-agent-operation";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonParameter, jsonRead } from "../../core-store/pg-sql";
import { announceApprovalChange } from "../../core-store/work-change";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import { getApprovalRequestById } from "../approval-reads";
import { buildInsertApprovalExecutionReceiptStatement } from "../approval-simulations";

export const PERSONAL_AGENT_OPERATION_ACTION = "poppy.operation";

/** Longest a first attempt may stay silent before its outcome counts as unknown. */
const ATTEMPT_LEASE_MS = 5 * 60_000;

type OperationExecution = {
	status: "running" | "executed" | "failed" | "unknown" | "queued";
	attempt: number;
	startedAt: string;
	finishedAt?: string;
};

export type PersonalAgentOperationClaim =
	| { status: "claimed"; attempt: number }
	| { status: "answered"; response: PoppyOperationResponse }
	| { status: "outcome_unknown" };

export interface PersonalAgentOperationRecord {
	id: string;
	organizationId: string;
	tediId: string;
	description: string;
	/** Digest of the approved request; only the same request may be sent again. */
	requestHash: string;
	details: Record<string, JsonValue>;
	expiresAt: string;
	resolvedBy: string;
	resolution: string;
	now: string;
}

function executionOf(
	payload: Record<string, JsonValue>,
): OperationExecution | undefined {
	return payload.execution as unknown as OperationExecution | undefined;
}

/** What is already known about an operation; undefined when nobody claimed it. */
export async function findPersonalAgentOperation(
	db: DbClient,
	input: { id: string; organizationId: string },
) {
	const row = await getApprovalRequestById(db, input.id, input.organizationId);
	if (!row || row.actionType !== PERSONAL_AGENT_OPERATION_ACTION) return;
	const execution = executionOf(row.payload);
	const response = row.payload.executionResult as unknown as
		| PoppyOperationResponse
		| undefined;
	return {
		requestHash: row.payload.requestHash,
		execution,
		answered:
			(execution?.status === "executed" || execution?.status === "failed") &&
			response
				? response
				: undefined,
	};
}

/**
 * The approval row is the one claim on an operation: its id comes from the
 * operation, so of any number of concurrent approvals exactly one inserts it
 * and performs the action.
 */
export async function claimPersonalAgentOperation(
	db: DbClient,
	input: PersonalAgentOperationRecord,
): Promise<boolean> {
	const execution: OperationExecution = {
		status: "running",
		attempt: 1,
		startedAt: input.now,
	};
	const rows = await db
		.insert(tediApprovalRequests)
		.values({
			id: input.id,
			orgId: input.organizationId,
			tediId: input.tediId,
			actionType: PERSONAL_AGENT_OPERATION_ACTION,
			description: input.description,
			payload: {
				kind: "poppy_operation_v3",
				...input.details,
				requestHash: input.requestHash,
				execution,
			},
			status: "approved",
			createdAt: input.now,
			expiresAt: input.expiresAt,
			resolvedAt: input.now,
			resolvedBy: input.resolvedBy,
			resolution: input.resolution,
		})
		.onConflictDoNothing({ target: tediApprovalRequests.id })
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
	return rows.length === 1;
}

/**
 * Send an operation's action once more. An action that never reached the
 * system behind the tool may always go again. One that may have taken effect
 * goes again only when that system recognizes the repeated idempotency key.
 */
export async function reclaimPersonalAgentOperation(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		requestHash: string;
		repeatSafe: boolean;
		now: string;
	},
): Promise<number | null> {
	const current = await findPersonalAgentOperation(db, input);
	const execution = current?.execution;
	if (!execution || current.requestHash !== input.requestHash) return null;
	const stale =
		Date.parse(input.now) - Date.parse(execution.startedAt) > ATTEMPT_LEASE_MS;
	if (
		execution.status !== "queued" &&
		!(
			input.repeatSafe &&
			(execution.status === "unknown" ||
				(execution.status === "running" && stale))
		)
	)
		return null;
	const next: OperationExecution = {
		status: "running",
		attempt: execution.attempt + 1,
		startedAt: input.now,
	};
	const rows = await db
		.update(tediApprovalRequests)
		.set({
			payload: sql`${tediApprovalRequests.payload} || jsonb_build_object('execution', ${jsonParameter(next)})`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, PERSONAL_AGENT_OPERATION_ACTION),
				eq(tediApprovalRequests.executionStatus, execution.status),
				eq(
					jsonRead(
						tediApprovalRequests.payload,
						["execution", "attempt"],
						"number",
					),
					execution.attempt,
				),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (rows.length) announceApprovalChange(input.organizationId);
	return rows.length ? next.attempt : null;
}

/**
 * Record how an attempt ended. An answer from the system behind the tool is
 * final, whichever attempt brings it, and lands with its execution receipt in
 * one batch. An attempt without an answer only moves its own claim.
 */
export async function settlePersonalAgentOperation(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		attempt: number;
		outcome: PoppyOperationOutcome;
		response?: PoppyOperationResponse;
		responseHash: string;
		now: string;
	},
): Promise<boolean> {
	const current = await findPersonalAgentOperation(db, input);
	if (!current?.execution) return false;
	if (current.answered) return true;
	const answered = input.outcome === "performed" || input.outcome === "refused";
	const execution: OperationExecution = {
		status:
			input.outcome === "performed"
				? "executed"
				: input.outcome === "refused"
					? "failed"
					: input.outcome === "not_started"
						? "queued"
						: "unknown",
		attempt: answered ? current.execution.attempt : input.attempt,
		startedAt: current.execution.startedAt,
		finishedAt: input.now,
	};
	const update = db
		.update(tediApprovalRequests)
		.set({
			payload: sql`${tediApprovalRequests.payload} || ${jsonParameter({
				execution,
				...(answered ? { executionResult: input.response } : {}),
			})}`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, input.id),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, PERSONAL_AGENT_OPERATION_ACTION),
				answered
					? inArray(tediApprovalRequests.executionStatus, [
							"running",
							"unknown",
							"queued",
						])
					: and(
							eq(tediApprovalRequests.executionStatus, "running"),
							eq(
								jsonRead(
									tediApprovalRequests.payload,
									["execution", "attempt"],
									"number",
								),
								input.attempt,
							),
						),
			),
		)
		.returning({ id: tediApprovalRequests.id });
	if (!answered) {
		const rows = await update;
		if (rows.length) announceApprovalChange(input.organizationId);
		return rows.length === 1;
	}
	const receipt = {
		id: `receipt:${input.id}`,
		organizationId: input.organizationId,
		approvalRequestId: input.id,
		idempotencyKey: input.id,
		canonicalInputHash: String(current.requestHash),
		recordHash: input.responseHash,
		baselineFenceOutcome: "not_checked" as const,
		providerReceiptRefs: [],
		executedAt: input.now,
		createdAt: input.now,
	};
	try {
		// The receipt id is the operation's, so a second answer rolls back whole.
		await db.batch([
			buildInsertApprovalExecutionReceiptStatement(
				db,
				input.outcome === "performed"
					? {
							...receipt,
							outcome: "succeeded",
							observedResult: { ...input.response } as Record<
								string,
								JsonValue
							>,
						}
					: {
							...receipt,
							outcome: "failed",
							observedError: {
								code: "refused",
								message: (input.response?.content ?? [])
									.map((part) => part.text)
									.join("\n")
									.slice(0, 2000),
								retryable: false,
							},
						},
			),
			update,
		]);
	} catch (error) {
		if ((await findPersonalAgentOperation(db, input))?.answered) return true;
		throw error;
	}
	announceApprovalChange(input.organizationId);
	return true;
}
