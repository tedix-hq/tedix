import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { jsonRead, jsonType } from "../core-store/dialect";
import { kernelRunStoredColumns, runTargetTediId } from "./kernel-run-json";
import { type KernelRuntimeRun } from "./kernel-runtime-runs";

export async function readPendingWorkflowHint(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		excludeRunId: string;
	},
): Promise<string | null> {
	try {
		const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
		const rows = await db
			.select({
				id: kernelRuntimeRuns.id,
				status: kernelRuntimeRuns.status,
				metadata: kernelRuntimeRuns.metadata,
			})
			.from(kernelRuntimeRuns)
			.where(
				and(
					eq(kernelRuntimeRuns.organizationId, input.organizationId),
					eq(kernelRuntimeRuns.conversationId, input.conversationId),
				),
			)
			.orderBy(desc(kernelRuntimeRuns.updatedAt))
			.limit(5);
		const priorRun = rows.find((row) => row.id !== input.excludeRunId);
		if (!priorRun || priorRun.status !== "completed") return null;
		const metadata = priorRun.metadata as Record<string, unknown> | null;
		const route = metadata?.kernelRoute as Record<string, unknown> | null;
		const hint = route?.workflowHint;
		return route?.routeKind === "run_workflow" &&
			typeof hint === "string" &&
			hint.trim()
			? hint.trim()
			: null;
	} catch (error) {
		console.warn("pending_workflow_hint_read_failed", {
			errorClass: error instanceof Error ? error.constructor.name : "unknown",
		});
		return null;
	}
}

/** Conversation-bound pending delegation; completed follow-ups cannot hide it. */
export async function readLatestRunAwaitingDelegationApproval(
	db: DbQueryClient,
	input: {
		organizationId: string;
		conversationId: string;
		excludeRunId: string;
		targetTediId?: string;
	},
): Promise<KernelRuntimeRun | null> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const [row] = await db
		.select(kernelRunStoredColumns(db))
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.conversationId, input.conversationId),
				eq(kernelRuntimeRuns.status, "requires_approval"),
				ne(kernelRuntimeRuns.id, input.excludeRunId),
				isNull(kernelRuntimeRuns.childRunId),
				input.targetTediId
					? sql`${runTargetTediId(db)} = ${input.targetTediId}`
					: undefined,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegation", "decision", "mode"])} = 'needs_approval'`,
				sql`${jsonType(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder"])} = 'object'`,
				sql`${jsonType(db, kernelRuntimeRuns.metadata, ["homeDelegation", "workOrder", "targetTediId"])} = 'string' AND length(${runTargetTediId(db)}) > 0`,
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["homeDelegation", "resolutionStatus"])} IS NULL`,
			),
		)
		.orderBy(desc(kernelRuntimeRuns.updatedAt), desc(kernelRuntimeRuns.id))
		.limit(1);
	return row ?? null;
}

/** Exact evidence only; caller must separately authorize conversation access. */
export async function findKernelRuntimeRunForOutputRevision(
	db: DbQueryClient,
	input: { organizationId: string; outputId: string; revisionId: string },
): Promise<{ id: string; conversationId: string } | null> {
	// Status and output are checked here, not in SQL: with a status equality the
	// planner prefers the (organization_id, status) index while most
	// output_revision_id values are NULL, and reads every completed run.
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const rows = await db
		.select({
			id: kernelRuntimeRuns.id,
			conversationId: kernelRuntimeRuns.conversationId,
			status: kernelRuntimeRuns.status,
			outputId: jsonRead(db, kernelRuntimeRuns.metadata, [
				"kernelOutputReceipt",
				"outputId",
			]),
		})
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.outputRevisionId, input.revisionId),
			),
		)
		.limit(10);
	const matches = rows.filter(
		(row) => row.status === "completed" && row.outputId === input.outputId,
	);
	return matches.length === 1
		? { id: matches[0]!.id, conversationId: matches[0]!.conversationId }
		: null;
}
