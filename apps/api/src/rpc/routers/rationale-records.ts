/**
 * oRPC Rationale Records Router
 * Tedi decision journal — the "why" behind every action
 *
 * REST Endpoints:
 * POST   /rationale-records                       - Create record (auth + tedis:update)
 * GET    /rationale-records                       - List records (user auth)
 * GET    /rationale-records/{id}                  - Get record (user auth)
 * GET    /rationale-records/chain/{tediId}        - Get rationale chain (user/tedi auth)
 * POST   /rationale-records/{id}/complete         - Complete with outcome (auth + tedis:update)
 * DELETE /rationale-records/{id}                  - Delete record (user auth)
 *
 * Policy, runtime events, decision history and completion effects live in the
 * sibling rationale-records-*.ts modules.
 */

import { implement } from "@orpc/server";
import { rationaleRecordsContract } from "@tedix/api-contract/contracts/rationale-records";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { listRationaleRecords } from "@tedix/db/queries/rationale-records/list";
import {
	getRationaleChain,
	getRationaleRecordById,
} from "@tedix/db/queries/rationale-records/reads";
import {
	completeRationaleRecord,
	createRationaleRecord,
	createRationaleRecordIdempotent,
	deleteRationaleRecord,
} from "@tedix/db/queries/rationale-records/writes";
import { getObjectiveById } from "@tedix/db/queries/tedi-objectives";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	getDecisionForWrite,
	resolveDecisionReader,
	toolDecisionOrigin,
} from "../../services/decision-reader";
import {
	emitFactFeedbackForOutcome,
	parseEvidencePayload,
} from "../../services/brain-feedback";
import { episodeTraceId } from "../episode-trace";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	skipOutputValidation,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { applyRationaleCompletionEffects } from "./rationale-records-completion";
import {
	emitDecisionCompletedRuntimeEvent,
	emitDecisionRecordedRuntimeEvent,
} from "./rationale-records-events";
import { loadRationaleDecisionHistory } from "./rationale-records-history";
import {
	deriveWriteAndCloseProofRef,
	hasRationaleExecutionLink,
	isIdempotentRationaleCompletion,
	orgScopeForRead,
	rationaleIdempotencyUuid,
	recordOrgScope,
	resolveWriteOrgId,
} from "./rationale-records-policy";

const rationaleOs = implement(rationaleRecordsContract).$context<BaseContext>();
const authOs = rationaleOs.use(withAuth);

const createProcedure = authOs.create
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const episodeTrace = episodeTraceId(context.headers);

		// Hard invariant: a rationale record is an evidence-linked decision
		// episode or it is rejected. No compat path for unlinked writes.
		if (!hasRationaleExecutionLink(input)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"UNLINKED_RATIONALE: write_rationale requires at least one execution link — runId, workItemId, or toolCallRefs[] (tool-call spans from the runtime event ledger)",
			);
		}

		// Enforce org-from-context: a non-platform caller may only write for
		// their own org; reject a client-supplied foreign orgId.
		const orgId = resolveWriteOrgId(context, input.orgId);

		// Every linked row must belong to the record's organization: completing
		// the record later writes to the objective (gate graduation).
		if (!(await getTediByIdForOrganization(context.db, input.tediId, orgId))) {
			throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		}
		if (
			input.objectiveId &&
			!(await getObjectiveById(context.db, input.objectiveId, orgId))
		) {
			throw createError(ErrorCodes.NOT_FOUND, "Objective not found");
		}
		if (
			input.approvalRequestId &&
			!(await getApprovalRequestById(
				context.db,
				input.approvalRequestId,
				orgId,
			))
		) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}

		const id = input.idempotencyKey
			? await rationaleIdempotencyUuid({
					organizationId: orgId,
					tediId: input.tediId,
					key: input.idempotencyKey,
				})
			: crypto.randomUUID();
		// Evidence is what the caller cited; the runtime runs its own targeted
		// memory search first. An org-wide fact sort here stalled writes 5-20 s.
		const parsedEvidence = {
			...parseEvidencePayload(input.evidence),
			...(await toolDecisionOrigin(context, input)),
		};
		const evidence = input.idempotencyKey
			? {
					...parsedEvidence,
					rationaleIdempotencyKey: input.idempotencyKey,
				}
			: parsedEvidence;
		const createInput = {
			id,
			tediId: input.tediId,
			orgId,
			action: input.action,
			rationale: input.rationale,
			category: input.category,
			confidence: input.confidence,
			evidence: toJsonRecord(evidence),
			approvalRequestId: input.approvalRequestId,
			objectiveId: input.objectiveId,
			runId: input.runId,
			workItemId: input.workItemId,
			toolCallRefs: input.toolCallRefs,
			createdAt: new Date().toISOString(),
		};
		const creation = input.idempotencyKey
			? await createRationaleRecordIdempotent(context.db, createInput)
			: {
					record: await createRationaleRecord(context.db, createInput),
					created: true,
				};
		const { record, created } = creation;
		if (
			!created &&
			(record.orgId !== orgId ||
				record.tediId !== input.tediId ||
				record.action !== input.action ||
				record.rationale !== input.rationale ||
				record.category !== input.category ||
				record.confidence !== input.confidence ||
				record.evidence.rationaleIdempotencyKey !== input.idempotencyKey)
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Rationale idempotency key is already bound to different input",
			);
		}
		// Cognitive-event bridge — surface the decision on the runtime spine.
		if (created)
			emitDecisionRecordedRuntimeEvent(
				context,
				{
					organizationId: orgId,
					tediId: input.tediId,
					rationaleRecordId: id,
					action: input.action,
					category: input.category,
					confidence: input.confidence,
					objectiveId: input.objectiveId,
					approvalRequestId: input.approvalRequestId,
					evidence,
					createdAt: record.createdAt,
				},
				episodeTrace,
			);

		let responseRecord = record;

		// Auto-complete if outcomeStatus was provided (write + close in one call).
		// Proof gate: a `success` close needs a span-checkable proof ref;
		// for write+close the record's own execution link is the proof span.
		if (input.outcomeStatus && responseRecord.outcomeStatus === "pending") {
			const completedRecord = await completeRationaleRecord(
				context.db,
				id,
				orgId,
				{
					outcome: input.outcome ?? input.rationale,
					outcomeStatus: input.outcomeStatus,
					proofRef:
						input.outcomeStatus === "success"
							? deriveWriteAndCloseProofRef(input)
							: input.proofRef,
					completedAt: new Date().toISOString(),
				},
			);
			if (completedRecord) {
				responseRecord = completedRecord;
				// decision.completed for the write-and-close path (see complete proc).
				emitDecisionCompletedRuntimeEvent(
					context,
					completedRecord,
					episodeTrace,
				);
			}
			// Also emit memory_feedback for referenced facts — keyed on the
			// RESOLVED status so an `unverified` claim never credits facts as
			// a success would.
			try {
				emitFactFeedbackForOutcome(
					context.db,
					{ organizationId: responseRecord.orgId },
					evidence,
					responseRecord.outcomeStatus,
				).catch(() => {});
			} catch {}
		}

		const history = await loadRationaleDecisionHistory(context, {
			tediId: input.tediId,
			orgId,
			category: input.category,
			action: input.action,
		});

		return { ...responseRecord, ...history };
	});

const listProcedure = authOs.list
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const orgId = recordOrgScope(context);

		if (!orgId && !input?.tediId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"tediId is required for service binding calls",
			);
		}

		const limit = input?.limit ?? 50;
		const offset = input?.offset ?? 0;

		const { data, total } = await listRationaleRecords(context.db, {
			orgId: orgId ?? undefined,
			tediId: input?.tediId,
			category: input?.category,
			outcomeStatus: input?.outcomeStatus,
			search: input?.search,
			limit,
			offset,
			reader: await resolveDecisionReader(context, input?.tediId),
		});

		return {
			data,
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + limit < total,
			},
		};
	});

const getByIdProcedure = authOs.getById
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const orgId = recordOrgScope(context);
		const record = await getRationaleRecordById(
			context.db,
			input.id,
			await resolveDecisionReader(context),
		);
		if (!record) {
			throw createError(ErrorCodes.NOT_FOUND, "Rationale record not found");
		}
		if (orgId && record.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this rationale record",
			);
		}
		return record;
	});

const chainProcedure = authOs.chain
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		// Enforce org-from-context: scope the chain to the caller's org so a
		// foreign tediId resolves to nothing (platform principals see all).
		const orgId = orgScopeForRead(context);
		const data = await getRationaleChain(
			context.db,
			input.tediId,
			input.limit,
			orgId,
			await resolveDecisionReader(context, input.tediId),
		);
		return { data };
	});

const completeProcedure = authOs.complete
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const existing = await getDecisionForWrite(context, input.id);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Rationale record not found");
		}
		// Cross-tenant guard (same shape as delete/getById): an org-scoped
		// caller may only complete its own org's records. Placed BEFORE the
		// idempotency short-circuit so a foreign-org replay can't read the
		// record either. Platform principals (no org context) are exempt.
		const orgId = recordOrgScope(context);
		if (orgId && existing.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this rationale record",
			);
		}
		function replay(record: NonNullable<typeof existing>) {
			if (
				isIdempotentRationaleCompletion(
					record.outcomeStatus,
					input.outcomeStatus,
					{
						proofRefProvided: Boolean(input.proofRef),
					},
				)
			) {
				return record;
			}
			throw createError(
				ErrorCodes.CONFLICT,
				`Cannot complete record with status "${record.outcomeStatus}"`,
			);
		}
		if (existing.outcomeStatus !== "pending") return replay(existing);
		const evidence = parseEvidencePayload(existing.evidence);
		// Proof gate: completeRationaleRecord resolves a proof-less
		// `success` claim to `unverified`. All downstream success-gated effects
		// key on the RESOLVED status (`completed.outcomeStatus`), never the claim.
		const completed = await completeRationaleRecord(
			context.db,
			input.id,
			orgId ?? existing.orgId,
			{
				outcome: input.outcome,
				outcomeStatus: input.outcomeStatus,
				proofRef: input.proofRef,
				completedAt: new Date().toISOString(),
				pendingOnly: true,
			},
		);
		if (!completed) {
			const latest = await getRationaleRecordById(context.db, input.id, null);
			if (
				latest?.orgId === existing.orgId &&
				latest.outcomeStatus !== "pending"
			) {
				return replay(latest);
			}
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Failed to complete rationale record",
			);
		}

		// Cognitive-event bridge — the OUTCOME of a decision (not just its
		// recording) on the runtime spine. Pairs with decision.recorded so a
		// replay shows decision → resolution. Best-effort, tedi-scoped.
		emitDecisionCompletedRuntimeEvent(
			context,
			completed,
			episodeTraceId(context.headers),
		);

		await applyRationaleCompletionEffects(
			context,
			existing,
			completed,
			evidence,
		);

		return completed;
	});

const deleteProcedure = authOs.delete
	.use(withAuthorization("tedis:update", "mcp:memory.admin"))
	.handler(async ({ input, context }) => {
		const orgId = recordOrgScope(context);
		const record = await getDecisionForWrite(context, input.id);
		if (!record) {
			throw createError(ErrorCodes.NOT_FOUND, "Rationale record not found");
		}
		if (orgId && record.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this rationale record",
			);
		}
		const deleted = await deleteRationaleRecord(
			context.db,
			input.id,
			orgId ?? record.orgId,
		);
		if (!deleted) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Failed to delete rationale record",
			);
		}
		return { success: true, deletedId: input.id };
	});

export const rationaleRecordsContractRouter = rationaleOs.router({
	create: createProcedure,
	list: skipOutputValidation(listProcedure),
	getById: skipOutputValidation(getByIdProcedure),
	chain: skipOutputValidation(chainProcedure),
	complete: completeProcedure,
	delete: deleteProcedure,
});
