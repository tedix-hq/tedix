import {
	WorkEvidenceCliRowSchema,
	WorkEventCliRowSchema,
	ListWorkEvidenceCliProjectionResultSchema,
	ListWorkEventCliProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import {
	getWorkItemEvidence,
	listWorkItemEvidence,
	submitWorkItemEvidence,
} from "@tedix/db/queries/work-items/evidence";
import { listWorkItemEvents } from "@tedix/db/queries/work-items/events";
import { toJsonRecord } from "@tedix/db/utils/json";
import { createError, ErrorCodes } from "../../orpc";
import {
	workObservationPrincipal,
	verifiedExternalAgent,
} from "../work-items-principal";
import {
	assertWorkItemAccess,
	rethrowWorkItemWriteError,
	factoryOs,
	cliLedgerOs,
} from "./policy-helpers";
import {
	normalizeSubmittedEvidence,
	previewWorkEvidence,
	resolveWorkEvidenceRow,
} from "../../../services/work-evidence-resolution";

export type WorkActor = {
	type: "user" | "tedi" | "external_agent" | "team" | "system";
	id: string;
	sessionId?: string;
};

async function resolveActor(
	context: Parameters<typeof workObservationPrincipal>[0],
	orgId: string,
): Promise<WorkActor> {
	const principal = await workObservationPrincipal(context, orgId);
	if (principal.type === "organization") {
		return {
			type: "system",
			id: principal.id,
			sessionId: principal.sessionId,
		};
	}
	return {
		type: principal.type,
		id: principal.id,
		sessionId: principal.sessionId,
	};
}

export const submitEvidenceProcedure = factoryOs.submitEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const actor = await resolveActor(context, workItem.orgId);
		const external =
			actor.type === "external_agent"
				? await verifiedExternalAgent(context, workItem.orgId)
				: null;
		try {
			const normalized = await normalizeSubmittedEvidence(context, {
				uri: input.uri,
				metadata: input.metadata ? toJsonRecord(input.metadata) : undefined,
			});
			const evidence = await submitWorkItemEvidence(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				externalSessionKey: external?.externalSessionKey,
				claimKey: input.claimKey,
				kind: input.kind,
				uri: normalized.uri,
				digest: normalized.digest,
				mediaType: normalized.mediaType,
				label: input.label,
				metadata: normalized.metadata,
				submittedBy: actor,
				submittedAt: new Date().toISOString(),
			});
			// Evidence is recorded telemetry, not a gate: nothing is woken, no
			// readback is performed, and no disposition is required
			// (decisions/minimal-gates-over-pre-proof.md).
			return resolveWorkEvidenceRow(context, evidence);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const listEvidenceProcedure = factoryOs.listEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		return listWorkItemEvidence(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			cursor: input.cursor
				? { submittedAt: input.cursor.at, id: input.cursor.id }
				: undefined,
			limit: input.limit,
		}).then(async (page) => ({
			data: await Promise.all(
				page.data.map((row) => resolveWorkEvidenceRow(context, row)),
			),
			nextCursor: page.nextCursor
				? { at: page.nextCursor.submittedAt, id: page.nextCursor.id }
				: null,
		}));
	},
);

export const previewEvidenceProcedure = factoryOs.previewEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const evidence = await getWorkItemEvidence(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			evidenceId: input.evidenceId,
		});
		if (!evidence)
			throw createError(ErrorCodes.NOT_FOUND, "Work evidence not found");
		return previewWorkEvidence(context, evidence);
	},
);

export const listEventsProcedure = factoryOs.listEvents.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const events = await listWorkItemEvents(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			afterSequence: input.afterSequence,
			limit: input.limit,
		});
		return {
			events,
			nextSequence:
				events.length === input.limit
					? events[events.length - 1]!.sequence
					: null,
		};
	},
);

export const listEvidenceCliProjectionProcedure =
	cliLedgerOs.listEvidenceCliProjection.handler(async ({ input, context }) => {
		const w = await assertWorkItemAccess(context, input.id);
		const p = await listWorkItemEvidence(context.db, {
			orgId: w.orgId,
			workItemId: w.id,
			cursor: input.cursor
				? { submittedAt: input.cursor.at, id: input.cursor.id }
				: undefined,
			limit: input.limit,
		});
		const rows = await Promise.all(
			p.data.map((row) => resolveWorkEvidenceRow(context, row)),
		);
		return ListWorkEvidenceCliProjectionResultSchema.parse({
			data: rows.map((row) => WorkEvidenceCliRowSchema.strip().parse(row)),
			nextCursor: p.nextCursor
				? { at: p.nextCursor.submittedAt, id: p.nextCursor.id }
				: null,
		});
	});

export const listEventCliProjectionProcedure =
	cliLedgerOs.listEventCliProjection.handler(async ({ input, context }) => {
		const w = await assertWorkItemAccess(context, input.id);
		const rows = await listWorkItemEvents(context.db, {
			orgId: w.orgId,
			workItemId: w.id,
			afterSequence: input.afterSequence,
			limit: input.limit,
		});
		return ListWorkEventCliProjectionResultSchema.parse({
			events: rows.map((row) => WorkEventCliRowSchema.strip().parse(row)),
			nextSequence: rows.length === input.limit ? rows.at(-1)!.sequence : null,
		});
	});
