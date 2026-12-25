import {
	CardFeedbackAnchorSchema,
	CardFeedbackFieldSchema,
	type KeptCardHunk,
	type CardAnchorResolution,
} from "@tedix/api-contract/schemas/card-revisions";
import { DeckCurationStateSchema } from "@tedix/api-contract/schemas/deck-curation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import {
	getCardRevision,
	latestCardChangeRequest,
	listCardRevisions,
} from "@tedix/db/queries/work-items/card-revisions";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	WorkProposalMetadataSchema,
	type WorkProposal,
} from "@tedix/api-contract/schemas/work-proposals";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { cardOriginalBody, cardRevisionAccess } from "./card-revision-history";
import { saveCardRevision } from "./card-revision-write";

export {
	cardOriginalBody,
	cardOwningTedi,
	cardRevisionAccess,
	readCardHistory,
} from "./card-revision-history";

export async function ensureCardInitialRevision(
	context: BaseContext,
	access: Awaited<ReturnType<typeof cardRevisionAccess>>,
) {
	const { orgId, request } = access;
	const history = await listCardRevisions(context.db, orgId, request.id);
	if (history.length) return history;
	const saved = await saveCardRevision(context.db, {
		orgId,
		requestId: request.id,
		expectedVersion: request.version,
		expectedRevision: 0,
		body: cardOriginalBody(request),
		proposal:
			WorkProposalMetadataSchema.safeParse(request.metadata).data?.proposal ??
			null,
		cause: "initial",
		actorType: request.creatorType,
		actorId: request.creatorId,
		actorSessionId: request.creatorSessionId ?? undefined,
	});
	if (!saved)
		throw createError(
			ErrorCodes.CONFLICT,
			"The card changed; reload it before asking for changes",
		);
	return [saved];
}

export async function reviseCardContent(
	context: BaseContext,
	input: {
		requestId: string;
		expectedRequestVersion: number;
		expectedRevision: number;
		body?: string;
		proposal?: WorkProposal;
		responseId?: string;
		restoreRevision?: number;
		summary?: string;
		keptHunks?: KeptCardHunk[];
		anchorsResolved?: CardAnchorResolution[];
	},
) {
	const access = await cardRevisionAccess(context, input.requestId);
	const { orgId, request, actor, recipient, owner } = access;
	if (credentialCard(`${request.subject} ${request.prompt}`, request.metadata))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Use connection settings to update credentials",
		);
	if (
		request.version !== input.expectedRequestVersion ||
		(request.status !== "open" &&
			!(
				recipient &&
				input.restoreRevision &&
				request.status === "cancelled" &&
				DeckCurationStateSchema.safeParse(request.metadata.curation).success
			))
	)
		throw createError(ErrorCodes.CONFLICT, "The card changed; reload it");
	const history = await ensureCardInitialRevision(context, access);
	const latest = history.at(-1)!;
	if (
		request.status === "cancelled" &&
		!matchesCurationInstruction(latest.instruction, request.metadata.curation)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an immutable curator supersession can be restored",
		);
	if (
		latest.revision !== input.expectedRevision &&
		!(input.expectedRevision === 0 && latest.revision === 1)
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"A newer revision is available; reload the card",
		);
	const change = await latestCardChangeRequest(context.db, orgId, request.id);
	if (!recipient && input.keptHunks?.length)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the recipient can keep original wording",
		);
	const anchors = CardFeedbackAnchorSchema.array().safeParse(
		change?.metadata.anchors,
	).data;
	if (
		input.anchorsResolved?.some(
			(resolution) => resolution.index >= (anchors?.length ?? 0),
		)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Comment resolution refers to an unavailable comment",
		);
	if (
		!recipient &&
		(!owner ||
			!change ||
			change.id !== input.responseId ||
			history.some((r) => r.responseId === change.id))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The owning agent must cite the current change request responseId",
		);
	if (!recipient && input.restoreRevision)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the recipient can restore a version",
		);
	const restored = input.restoreRevision
		? await getCardRevision(
				context.db,
				orgId,
				request.id,
				input.restoreRevision,
			)
		: undefined;
	const body = restored?.body ?? input.body;
	if (!body)
		throw createError(ErrorCodes.BAD_REQUEST, "That version is unavailable");
	const plan = WorkProposalMetadataSchema.safeParse(request.metadata);
	const proposal = restored?.proposal ?? input.proposal;
	if (plan.success && (!proposal || proposal.key !== plan.data.proposal.key))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Include the revised structured proposal with the same plan key so approval creates exactly the new plan",
		);
	if (proposal && !plan.success)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This card is not a structured plan",
		);
	if (request.metadata.schema === "tedix.outbound.v1") {
		if (!recipient || !request.workItemId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Use the outbound review flow as the configured reviewer",
			);
		const { call } = await import("@orpc/server");
		const { outboundRouter } = await import("../rpc/routers/work-outbound");
		const current = await call(
			outboundRouter.get,
			{ workItemId: request.workItemId },
			{ context },
		);
		await call(
			outboundRouter.act,
			{
				workItemId: request.workItemId,
				expectedVersion: current.version,
				action: "edit",
				body,
				restoreRevision: input.restoreRevision,
				summary: input.summary,
				keptHunks: input.keptHunks,
			},
			{ context },
		);
		return (await listCardRevisions(context.db, orgId, request.id)).at(-1)!;
	}
	let curation;
	const handled = DeckCurationStateSchema.safeParse(request.metadata.curation);
	if (restored && recipient && handled.success && handled.data.internalTask) {
		const task = await getWorkItemById(
			context.db,
			handled.data.internalTask.taskId,
			orgId,
		);
		const source = DecisionEnvelopeSchema.safeParse(
			request.metadata.decisionDeck,
		);
		const effect = source.success
			? source.data.options.find((option) => option.intent === "approve")
					?.effect
			: undefined;
		if (
			!task ||
			effect?.kind !== "create_owner_task" ||
			task.sourceIntentId !== `decision-owner-task:${request.id}` ||
			task.parentWorkItemId !== effect.workItemId ||
			task.accountableOwnerType !== "user" ||
			task.accountableOwnerId !== request.targetId ||
			task.title !== effect.title ||
			task.description !== effect.description ||
			task.metadata?.source !== "decision-owner-task" ||
			task.metadata?.requestId !== request.id ||
			task.metadata?.sendingReservedForOwner !== true
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The internal task receipt is unavailable",
			);
		if (task.disposition !== "cancelled") {
			const { call } = await import("@orpc/server");
			const { cancelFactoryWorkItemProcedure } =
				await import("../rpc/routers/work-items/work-item-review");
			await call(
				cancelFactoryWorkItemProcedure,
				{
					id: task.id,
					reason: "Recipient undid the agent's internal task decision",
				},
				{ context },
			);
		}
	}
	if (
		restored &&
		DeckCurationStateSchema.safeParse(request.metadata.curation).success
	) {
		try {
			curation = DeckCurationStateSchema.parse(
				JSON.parse(restored.instruction ?? "null"),
			);
			curation.revision = latest.revision + 1;
		} catch {
			curation = DeckCurationStateSchema.parse({
				schema: "tedix.deck-curation.v1",
				status: "open",
				successorId: null,
				penalty: 0,
				reason: "Restored original card",
				evidenceRefs: [],
				model: null,
				exampleIds: [],
			});
		}
	}
	const cause = restored
		? "restore"
		: recipient
			? "human_edit"
			: "agent_rewrite";
	const revision = await saveCardRevision(context.db, {
		orgId,
		requestId: request.id,
		expectedVersion: request.version,
		expectedRevision: latest.revision,
		...(curation
			? { curation, expectedStatus: request.status as "open" | "cancelled" }
			: {}),
		body,
		cause,
		proposal: proposal ?? null,
		actorType: actor.type,
		actorId: actor.id,
		actorSessionId: actor.sessionId,
		instruction: curation
			? JSON.stringify(curation)
			: typeof change?.metadata.instruction === "string"
				? change.metadata.instruction
				: undefined,
		responseId: change?.id,
		field:
			CardFeedbackFieldSchema.safeParse(change?.metadata.field).data ?? "draft",
		anchors,
		anchorsResolved: input.anchorsResolved,
		summary: input.summary,
		keptHunks: input.keptHunks,
		parentRevision: restored?.revision ?? latest.revision,
	});
	if (!revision)
		throw createError(
			ErrorCodes.CONFLICT,
			"The card changed during the rewrite; reload it",
		);
	const { syncSupportDraftFromCard } = await import("./support-draft-decision");
	await syncSupportDraftFromCard(context, request, body, {
		key: `card-revision:${revision.id}`,
		actorType: actor.type,
		actorId: actor.id,
	});
	const { queueDeckCuration } = await import("./deck-curation-trigger");
	await queueDeckCuration(
		context,
		{ ...request, status: curation?.status ?? request.status },
		actor,
	);
	// The changed card gets a new summary now, not when someone next opens it.
	const revised = await getWorkInteraction(context.db, {
		orgId,
		interactionId: request.id,
	});
	if (revised?.status === "open") {
		const { queueCardFaceWrite } = await import("./card-face-writer");
		queueCardFaceWrite(context, revised);
	}
	return revision;
}

function matchesCurationInstruction(
	instruction: string | null,
	curation: unknown,
): boolean {
	if (instruction === null) return false;
	try {
		return (
			stableStringify(JSON.parse(instruction)) === stableStringify(curation)
		);
	} catch {
		return false;
	}
}
