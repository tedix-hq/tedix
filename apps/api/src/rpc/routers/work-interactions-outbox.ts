import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { hasAuthoritativeExternalWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { requireOrgId } from "../org-scope";
import type { BaseContext } from "../orpc";
import {
	readOs,
	requestOutput,
	rowAttention,
	rowResolution,
	validInboxRow,
} from "./work-interactions-shared";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { requireOwnerAdminWorkReader } from "./work-items/access-guards";

const auditText = WorkInteractionInboxRowSchema.shape.request.shape;

function fitAuditText(value: string, limit: number | null): string {
	const text = value.trim();
	if (limit === null || text.length <= limit) return text;
	const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "");
	return `${prefix.trimEnd()}…`;
}

/** Keep the page readable when a stored ledger row cannot be projected. */
function ledgerRows(
	rows: Awaited<ReturnType<typeof listWorkInteractionInbox>>["data"],
	canCancel: (row: { effectiveState: string }) => boolean,
	audit?: { executorId: string | undefined },
) {
	const executorId = audit?.executorId;
	return rows.flatMap((row) => {
		// Historical requests could omit the recipient. There is no principal to display.
		if (audit && (!row.request.targetType || !row.request.targetId)) return [];
		let request: ReturnType<typeof requestOutput>;
		try {
			request = requestOutput(
				row.request,
				rowAttention(row),
				rowResolution(row),
			);
		} catch {
			console.warn("Skipped invalid Work interaction inbox row", {
				interactionId: row.request.id,
				issues: [{ path: "request.requestedFromId", code: "missing" }],
			});
			return [];
		}
		return validInboxRow(
			WorkInteractionInboxRowSchema,
			{
				request: audit
					? {
							...request,
							subject: fitAuditText(
								request.subject,
								auditText.subject.maxLength,
							),
							prompt: fitAuditText(request.prompt, auditText.prompt.maxLength),
						}
					: request,
				effectiveState: row.effectiveState,
				canRespond:
					executorId !== undefined &&
					row.effectiveState === "open" &&
					row.request.targetType === "external_agent" &&
					row.request.targetId === executorId,
				canCancel: canCancel(row),
				workItem: row.workItem?.id ? row.workItem : null,
				responseCount: row.responseCount,
			},
			row.request.id,
		);
	});
}

export const listOutboxProcedure = readOs.listOutbox.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		const observedAt = new Date().toISOString();
		const page = await listWorkInteractionInbox(context.db, {
			orgId,
			states: input.states,
			kinds: input.kinds,
			urgency: input.urgency,
			workItemId: input.workItemId,
			projectId: input.projectId,
			creatorType: caller.type,
			creatorId: caller.id,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		return {
			data: ledgerRows(page.data, (row) => row.effectiveState === "open"),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	},
);

/**
 * The same executor rule as reading one request: an external agent with the
 * live Attempt on a Work Item reads that Work's requests.
 */
async function liveExecutorOfWork(
	context: BaseContext,
	orgId: string,
	workItemId: string,
) {
	const actor = await verifiedActiveWorkActor(context, orgId).catch(() => null);
	return actor?.type === "external_agent" &&
		(await hasAuthoritativeExternalWorkItemAttempt(context.db, {
			orgId,
			workItemId,
			executorId: actor.id,
			sessionId: actor.sessionId,
			externalSessionKey: actor.externalSessionKey,
		}))
		? actor
		: null;
}

export const listAuditProcedure = readOs.listAudit.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const executor = input.workItemId
			? await liveExecutorOfWork(context, orgId, input.workItemId)
			: null;
		if (!executor)
			await requireOwnerAdminWorkReader(
				context,
				orgId,
				"Use your request inbox for requests addressed to you or your outbox for requests you created. Reading the organization-wide Work request audit",
			);
		const observedAt = new Date().toISOString();
		const page = await listWorkInteractionInbox(context.db, {
			orgId,
			excludeSessionCapture: true,
			states: input.states,
			kinds: input.kinds,
			urgency: input.urgency,
			workItemId: input.workItemId,
			projectId: input.projectId,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		return {
			data: ledgerRows(page.data, () => false, { executorId: executor?.id }),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	},
);
