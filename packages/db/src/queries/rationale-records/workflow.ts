import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, like, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import { skillRunArtifacts as schemaSkillRunArtifacts } from "../../schema/cognitive";
import { tediRationaleRecords as schemaTediRationaleRecords } from "../../schema/rationale-records";
import { toJsonRecord } from "../../utils/json";
import type { RationaleProofRef } from "./proof";

export type SkillWorkflowTerminalStatus = "completed" | "failed" | "canceled";

/** Terminal projection for the dispatch decision attached to one skill run. */
export function skillWorkflowDispatchOutcome(input: {
	runId: string;
	status: SkillWorkflowTerminalStatus;
	error?: string | null;
}): {
	outcome: string;
	outcomeStatus: "success" | "failure" | "partial";
	proofRef: RationaleProofRef | null;
} {
	if (input.status === "completed") {
		return {
			outcome: `Workflow run ${input.runId} completed.`,
			outcomeStatus: "success",
			proofRef: { kind: "run", ref: input.runId },
		};
	}
	if (input.status === "failed") {
		const error = input.error?.trim();
		return {
			outcome: error
				? `Workflow run ${input.runId} failed: ${error.slice(0, 1000)}`
				: `Workflow run ${input.runId} failed.`,
			outcomeStatus: "failure",
			proofRef: null,
		};
	}
	return {
		outcome: `Workflow run ${input.runId} was canceled.`,
		outcomeStatus: "partial",
		proofRef: null,
	};
}

interface SkillWorkflowCallArtifactLike {
	path: string;
	contentInline: string | null;
	outcome: string;
}

/** Digit-run / non-digit-run chunks of one path segment. */
const PATH_SEGMENT_CHUNKS = /\d+|\D+/g;

/**
 * Numeric-aware artifact-path comparator. Receipt paths embed unpadded
 * integers (`epochs/0/steps/x/2/attempts/1/calls/main/10.json`), so plain
 * lexicographic ordering put `10.json` before `2.json` and scrambled
 * toolCallRefs for any phase with >= 10 calls. Segments are compared
 * chunk-wise with digit runs compared as numbers.
 */
export function compareSkillWorkflowArtifactPaths(
	a: string,
	b: string,
): number {
	const aSegments = a.split("/");
	const bSegments = b.split("/");
	const segmentCount = Math.max(aSegments.length, bSegments.length);
	for (let i = 0; i < segmentCount; i++) {
		const aSegment = aSegments[i];
		const bSegment = bSegments[i];
		if (aSegment === undefined) return -1;
		if (bSegment === undefined) return 1;
		if (aSegment === bSegment) continue;
		const aChunks = aSegment.match(PATH_SEGMENT_CHUNKS) ?? [];
		const bChunks = bSegment.match(PATH_SEGMENT_CHUNKS) ?? [];
		const chunkCount = Math.max(aChunks.length, bChunks.length);
		for (let j = 0; j < chunkCount; j++) {
			const aChunk = aChunks[j];
			const bChunk = bChunks[j];
			if (aChunk === undefined) return -1;
			if (bChunk === undefined) return 1;
			if (aChunk === bChunk) continue;
			const aNumeric = /^\d+$/.test(aChunk);
			const bNumeric = /^\d+$/.test(bChunk);
			if (aNumeric && bNumeric) {
				const delta = Number(aChunk) - Number(bChunk);
				if (delta !== 0) return delta;
				// Same value, different padding ("01" vs "1"): fall back to text.
			}
			return aChunk < bChunk ? -1 : 1;
		}
	}
	return 0;
}

/**
 * Project successful workflow MCP receipts into WS1 refs. Receipts that share
 * one idempotency key are one logical call even when a workflow replay wrote
 * more than one attempt artifact, so only the first successful receipt counts.
 */
export function skillWorkflowToolCallRefs(
	runId: string,
	artifacts: readonly SkillWorkflowCallArtifactLike[],
): string[] {
	const parsed: Array<{
		identity: string;
		namespace: string;
		method: string;
		path: string;
	}> = [];
	for (const artifact of artifacts) {
		if (artifact.outcome !== "success" || !artifact.contentInline) continue;
		let payload: Record<string, JsonValue>;
		try {
			const value = JSON.parse(artifact.contentInline) as unknown;
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			payload = toJsonRecord(value);
		} catch {
			continue;
		}
		if (
			payload.kind !== "workflow_mcp_call" ||
			payload.status !== "succeeded"
		) {
			continue;
		}
		const namespace =
			typeof payload.namespace === "string" ? payload.namespace.trim() : "";
		const method =
			typeof payload.method === "string" ? payload.method.trim() : "";
		if (!namespace || !method) continue;
		const identity =
			(typeof payload.idempotencyKey === "string" && payload.idempotencyKey) ||
			(typeof payload.callId === "string" && payload.callId) ||
			artifact.path;
		parsed.push({ identity, namespace, method, path: artifact.path });
	}
	parsed.sort((a, b) => compareSkillWorkflowArtifactPaths(a.path, b.path));
	const seen = new Set<string>();
	const refs: string[] = [];
	for (const call of parsed) {
		if (seen.has(call.identity)) continue;
		seen.add(call.identity);
		refs.push(
			`${runId}:step:${refs.length}:0:${call.namespace}.${call.method}`,
		);
		if (refs.length >= 64) break;
	}
	return refs;
}

/**
 * Reconcile the skill-workflow dispatch decision to the run's terminal truth.
 *
 * Dispatch only proves admission, not successful execution. Older writers
 * closed this record as success immediately, so this update intentionally
 * overwrites an existing terminal disposition when the canonical skill run
 * later fails or is canceled.
 *
 * Workflow-authored rationale receipts also share the runId. Some procedures
 * intentionally write the rationale before their final durable step and leave
 * it pending; without a second mutation they stayed pending forever even after
 * the skill run terminalized. After reconciling the dispatch row, conservatively
 * settle any remaining pending rows for the run: completed workflows become
 * partial unless the producer explicitly claimed/proved success, failures stay
 * failures, and cancellations stay partial. Exact tool-call receipts are
 * attached to both shapes without fabricating calls.
 */
export async function reconcileSkillWorkflowDispatchRationale(
	db: DbClient,
	input: {
		runId: string;
		status: SkillWorkflowTerminalStatus;
		error?: string | null;
		completedAt?: string;
	},
): Promise<number> {
	const skillRunArtifacts = coreTable(db, schemaSkillRunArtifacts);
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const terminal = skillWorkflowDispatchOutcome(input);
	const callArtifacts = await db
		.select({
			path: skillRunArtifacts.path,
			contentInline: skillRunArtifacts.contentInline,
			outcome: skillRunArtifacts.outcome,
		})
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, input.runId),
				like(skillRunArtifacts.path, "%/calls/%"),
			),
		)
		.orderBy(skillRunArtifacts.path)
		.limit(256);
	const toolCallRefs = skillWorkflowToolCallRefs(input.runId, callArtifacts);
	const dispatchRows = await db
		.update(tediRationaleRecords)
		.set({
			outcome: terminal.outcome,
			outcomeStatus: terminal.outcomeStatus,
			proofRef: terminal.proofRef,
			...(toolCallRefs.length > 0 ? { toolCallRefs } : {}),
			completedAt: input.completedAt ?? new Date().toISOString(),
		})
		.where(
			and(
				eq(tediRationaleRecords.runId, input.runId),
				sql`${jsonRead(db, tediRationaleRecords.evidence, ["kind"])} = 'skill_workflow_dispatch'`,
			),
		)
		.returning({ id: tediRationaleRecords.id });

	const receiptOutcome =
		input.status === "completed"
			? {
					outcome: `Workflow run ${input.runId} completed; the workflow-authored rationale did not provide an explicit terminal verdict.`,
					outcomeStatus: "partial" as const,
					proofRef: { kind: "run" as const, ref: input.runId },
				}
			: terminal;
	const receiptRows = await db
		.update(tediRationaleRecords)
		.set({
			outcome: receiptOutcome.outcome,
			outcomeStatus: receiptOutcome.outcomeStatus,
			proofRef: receiptOutcome.proofRef,
			...(toolCallRefs.length > 0 ? { toolCallRefs } : {}),
			completedAt: input.completedAt ?? new Date().toISOString(),
		})
		.where(
			and(
				eq(tediRationaleRecords.runId, input.runId),
				eq(tediRationaleRecords.outcomeStatus, "pending"),
			),
		)
		.returning({ id: tediRationaleRecords.id });
	return dispatchRows.length + receiptRows.length;
}
