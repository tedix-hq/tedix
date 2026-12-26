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
import { verifiedExternalAgent } from "../work-items-external-agent-session";
import { workObservationPrincipal } from "../work-items-principal";
import { assertWorkItemAccess, resolveWorkItemId } from "./access-guards";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { factoryOs, cliLedgerOs } from "./work-authorization";
import {
	previewWorkEvidence,
	resolveWorkEvidenceRow,
} from "../../../services/work-evidence-read";
import { normalizeSubmittedEvidence } from "../../../services/work-evidence-resolution";
import { AGENT_RUN_SOURCE } from "@tedix/db/queries/work-items/agent-run-sources";
import {
	AGENT_RUN_SCREENSHOT_CLAIM,
	AgentRunDesktopTargetSchema,
} from "@tedix/api-contract/schemas/work-agent-runs";
import { WORK_RUN_STEER_SCOPE } from "@tedix/api-contract/schemas/work-attempt-steps";
import type { BaseContext } from "../../orpc";
import { logAttemptMetadataShape } from "../../../lib/safe-log-metadata";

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
		logAttemptMetadataShape("submitEvidence", input.metadata);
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
			rethrowWorkItemWriteError(
				error,
				input.attemptId ? { attemptId: input.attemptId } : {},
			);
		}
	},
);

export const listEvidenceProcedure = factoryOs.listEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(
			context,
			await resolveWorkItemId(context, input.id),
		);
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

export function desktopRunTarget(
	context: BaseContext,
	item: Awaited<ReturnType<typeof assertWorkItemAccess>>,
) {
	if (
		context.authType !== "service-binding" ||
		!context.tediId ||
		!context.tediScopes?.includes(WORK_RUN_STEER_SCOPE) ||
		item.stewardType !== "tedi" ||
		item.stewardId !== context.tediId ||
		item.executorType !== "external_agent" ||
		item.metadata?.source !== AGENT_RUN_SOURCE
	)
		return undefined;
	return AgentRunDesktopTargetSchema.safeParse(item.metadata.localDesktop).data;
}

export function isDesktopRunScreenshot(
	row: NonNullable<Awaited<ReturnType<typeof getWorkItemEvidence>>>,
	workspaceId: string,
) {
	const prefix = `tedix://workspaces/${workspaceId}/files/`;
	return (
		row.attemptId !== null &&
		row.submittedByType === "external_agent" &&
		row.disposition !== "rejected" &&
		row.disposition !== "superseded" &&
		row.claimKey === AGENT_RUN_SCREENSHOT_CLAIM &&
		row.kind === "screenshot" &&
		row.uri.startsWith(prefix) &&
		/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
			row.uri.slice(prefix.length),
		)
	);
}

export const previewEvidenceProcedure = factoryOs.previewEvidence.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const target = input.agentRunScreenshot
			? desktopRunTarget(context, workItem)
			: undefined;
		if (input.agentRunScreenshot && !target)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only this local run's supervising tedi can read the screenshot",
			);
		const evidence = await getWorkItemEvidence(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			evidenceId: input.evidenceId,
		});
		if (!evidence)
			throw createError(ErrorCodes.NOT_FOUND, "Work evidence not found");
		if (target && !isDesktopRunScreenshot(evidence, target.workspaceId))
			throw createError(ErrorCodes.NOT_FOUND, "Local run screenshot not found");
		return previewWorkEvidence(context, evidence, input.agentRunScreenshot);
	},
);

export const listEventsProcedure = factoryOs.listEvents.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(
			context,
			await resolveWorkItemId(context, input.id),
		);
		// One extra row tells whether another page exists.
		const rows = await listWorkItemEvents(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			afterSequence: input.afterSequence,
			beforeSequence: input.beforeSequence,
			newestFirst: input.order === "newest_first",
			limit: input.limit + 1,
		});
		const events = rows.slice(0, input.limit);
		return {
			events,
			nextSequence: rows.length > input.limit ? events.at(-1)!.sequence : null,
		};
	},
);

export const listEvidenceCliProjectionProcedure =
	cliLedgerOs.listEvidenceCliProjection.handler(async ({ input, context }) => {
		const w = await assertWorkItemAccess(context, input.id);
		const p = await listWorkItemEvidence(context.db, {
			orgId: w.orgId,
			workItemId: w.id,
			claimKey: input.claimKey,
			disposition: input.disposition,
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
