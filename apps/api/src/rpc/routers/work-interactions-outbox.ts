import { fitInteractionText } from "@tedix/api-contract/utils/work-interaction-text";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { hasAuthoritativeExternalWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import {
	listQuestionWithdrawals,
	tryWithdrawOutdatedQuestions,
} from "@tedix/db/queries/work-items/outdated-questions";
import { requireOrgId } from "../org-scope";
import type { BaseContext } from "../orpc";
import {
	listedRequest,
	readOs,
	requestOutput,
	rowAttention,
	rowResolution,
	validInboxRow,
	withWithdrawal,
} from "./work-interactions-shared";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { requireOwnerAdminWorkReader } from "./work-items/access-guards";

const subjectMax =
	WorkInteractionInboxRowSchema.shape.request.shape.subject.maxLength!;
const RECENT_WITHDRAWAL_MS = 7 * 86_400_000;

/** Keep the page readable when a stored ledger row cannot be projected. */
async function ledgerRows(
	db: BaseContext["db"],
	orgId: string,
	rows: Awaited<ReturnType<typeof listWorkInteractionInbox>>["data"],
	canCancel: (row: { effectiveState: string }) => boolean,
	audit?: { executorId: string | undefined },
) {
	const executorId = audit?.executorId;
	const withdrawals = await listQuestionWithdrawals(
		db,
		orgId,
		rows.map((row) => row.request),
	);
	return rows.flatMap((row) => {
		let request: ReturnType<typeof requestOutput>;
		try {
			request = withWithdrawal(
				requestOutput(row.request, rowAttention(row), rowResolution(row)),
				withdrawals.get(row.request.id),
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
				request: listedRequest(
					audit
						? {
								...request,
								subject: fitInteractionText(request.subject, subjectMax),
							}
						: request,
				),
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
		// A cited task can change without an edit, for example when it is accepted.
		await tryWithdrawOutdatedQuestions(context.db, { orgId, creator: caller });
		const now = Date.now();
		const observedAt = new Date(now).toISOString();
		const page = await listWorkInteractionInbox(context.db, {
			orgId,
			states: input.states,
			kinds: input.kinds,
			urgency: input.urgency,
			workItemId: input.workItemId,
			projectId: input.projectId,
			creatorType: caller.type,
			creatorId: caller.id,
			withdrawnSince: input.recentWithdrawals
				? new Date(now - RECENT_WITHDRAWAL_MS).toISOString()
				: undefined,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		return {
			data: await ledgerRows(
				context.db,
				orgId,
				page.data,
				(row) => row.effectiveState === "open",
			),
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
		if (input.workItemId)
			await tryWithdrawOutdatedQuestions(context.db, {
				orgId,
				workItemId: input.workItemId,
			});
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
			data: await ledgerRows(context.db, orgId, page.data, () => false, {
				executorId: executor?.id,
			}),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	},
);
