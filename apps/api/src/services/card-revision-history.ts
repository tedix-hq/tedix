import { CARD_REVISION_STALL_MINUTES } from "@tedix/api-contract/schemas/card-revisions";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { getDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	cardChangeHasRevision,
	latestCardChangeRequest,
	listCardRevisions,
} from "@tedix/db/queries/work-items/card-revisions";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { requireOrgId } from "../rpc/org-scope";
import { verifiedActiveWorkActor } from "../rpc/routers/work-items-principal";

export async function cardOwningTedi(
	context: Pick<BaseContext, "db">,
	request: NonNullable<Awaited<ReturnType<typeof getWorkInteraction>>>,
) {
	const work = request.workItemId
		? await getWorkItemById(context.db, request.workItemId, request.orgId)
		: null;
	const id =
		work?.accountableOwnerType === "tedi" && work.accountableOwnerId
			? work.accountableOwnerId
			: request.creatorType === "tedi"
				? request.creatorId
				: null;
	const tedi = id
		? await getTediByIdForOrganization(context.db, id, request.orgId)
		: null;
	return tedi?.status === "active" && !tedi.retiredAt ? tedi.id : null;
}

export async function cardRevisionAccess(
	context: BaseContext,
	requestId: string,
) {
	const orgId = requireOrgId(context);
	const actor = await verifiedActiveWorkActor(context, orgId);
	const request = await getWorkInteraction(context.db, {
		orgId,
		interactionId: requestId,
	});
	const recipient =
		request?.targetType === "user" &&
		actor.type === "user" &&
		request.targetId === actor.id;
	const ownerTediId = request ? await cardOwningTedi(context, request) : null;
	const owner =
		actor.type === "tedi"
			? ownerTediId === actor.id
			: request?.creatorType === actor.type &&
				request.creatorId === actor.id &&
				(actor.type !== "external_agent" ||
					request.creatorSessionId === actor.sessionId);
	const curator =
		actor.type === "tedi" &&
		request?.targetType === "user" &&
		(await getDecisionLearningConfig(context.db, orgId)).deckCurators.some(
			(g) =>
				g.enabled &&
				g.tediId === actor.id &&
				g.recipientId === request.targetId,
		);
	if (!request || (!recipient && !owner && !curator))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only this card's recipient and owning agent can read its revisions",
		);
	return { orgId, actor, request, recipient, owner, ownerTediId, curator };
}

export function cardOriginalBody(
	request: Awaited<ReturnType<typeof cardRevisionAccess>>["request"],
) {
	const decision = DecisionEnvelopeSchema.safeParse(
		request.metadata.decisionDeck,
	);
	return typeof request.metadata.cardContent === "string"
		? request.metadata.cardContent
		: decision.success
			? (decision.data.preview?.body ?? request.prompt)
			: request.prompt;
}

export async function readCardHistory(
	context: BaseContext,
	{
		orgId,
		requestId,
		beforeRevision,
	}: { orgId: string; requestId: string; beforeRevision?: number },
) {
	const access = await cardRevisionAccess(context, requestId);
	if (access.orgId !== orgId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Card organization does not match the current organization",
		);
	const [revisions, change] = await Promise.all([
		listCardRevisions(context.db, orgId, requestId, beforeRevision),
		latestCardChangeRequest(context.db, orgId, requestId),
	]);
	const paired =
		change &&
		(await cardChangeHasRevision(context.db, orgId, requestId, change.id));
	const { readCardStyleRules } = await import("./card-style-rules");
	const open =
		change && !paired
			? {
					responseId: change.id,
					instruction:
						typeof change.metadata.instruction === "string"
							? change.metadata.instruction
							: change.body,
					requestedAt: change.respondedAt,
				}
			: null;
	// An owner that never applies the request must not lock the card for good.
	const stalled =
		open &&
		Date.now() - Date.parse(open.requestedAt) >
			CARD_REVISION_STALL_MINUTES * 60_000;
	return {
		revisions,
		styleRules: await readCardStyleRules(context, access),
		nextBeforeRevision:
			revisions[0] && revisions[0].revision > 1 ? revisions[0].revision : null,
		pending: stalled ? null : open,
		stalled: stalled ? open : null,
	};
}
