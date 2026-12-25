import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { laneHoldDecision } from "@tedix/api-contract/utils/lane-hold-decision";
import { claimDelegatedApproval } from "@tedix/db/queries/work-items/delegated-approvals";
import { hasWorkInteractionDecisionEffect } from "@tedix/db/queries/work-items/interaction-decision-effects";
import {
	respondToWorkInteraction,
	type RespondWorkInteractionParams,
} from "@tedix/db/queries/work-items/interaction-responses";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	recheckDecisionAction,
	staleDecisionError,
} from "./decision-action-recheck";
import { dispatchDecisionCardEffect } from "./decision-card-effects";

type Response = Omit<RespondWorkInteractionParams, "id" | "now">;

/** Claim before any effect. A lost result stays visible and cannot execute twice. */
export async function executeDecisionCardEffect(
	context: BaseContext,
	input: Response,
) {
	const { decisionEffect: _untrustedReceipt, ...clientMetadata } =
		input.metadata ?? {};
	input = { ...input, metadata: clientMetadata };
	let request = await getWorkInteraction(context.db, {
		orgId: input.orgId,
		interactionId: input.interactionId,
	});
	// A runner's hold request is plain text; its answers are derived, not stored.
	const parsed = DecisionEnvelopeSchema.safeParse(
		request?.metadata.decisionDeck ??
			(request ? (laneHoldDecision(request) ?? undefined) : undefined),
	);
	if (request?.metadata.decisionDeck !== undefined && !parsed.success)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This decision has an invalid effect or envelope",
		);
	if (!parsed.success || !parsed.data.options.some((option) => option.effect))
		return input;
	const delegated =
		request && input.responder.type !== "user"
			? await claimDelegatedApproval(context.db, {
					request,
					actor: input.responder,
					expectedVersion: input.expectedVersion,
					now: new Date().toISOString(),
					cardAction:
						typeof input.metadata?.cardAction === "string"
							? input.metadata.cardAction
							: "",
				})
			: null;
	if (delegated) {
		request = delegated.request;
		input = { ...input, expectedVersion: request.version };
	}
	if (
		!delegated &&
		(context.authType !== "user" ||
			input.responder.type !== "user" ||
			context.tediId)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the addressed person can execute a decision card",
		);
	if (
		!request ||
		request.status !== "open" ||
		request.version !== input.expectedVersion ||
		request.targetType !== input.responder.type ||
		request.targetId !== input.responder.id ||
		(request.expiresAt && request.expiresAt <= new Date().toISOString())
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"This decision changed; reload the card",
		);
	const option = parsed.data.options.find(
		(option) => option.id === input.metadata?.cardAction,
	);
	if (input.metadata?.decisionChoice === "change") {
		if (input.resolvesRequest)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"An edited proposal needs a new reviewed decision",
			);
		return input;
	}
	if (!option || option.intent !== input.metadata?.decisionChoice)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose an action offered by this decision",
		);
	const metadata = input.metadata ?? {};
	if (!option.effect) return { ...input, metadata };
	if (
		typeof request.metadata.cardContent === "string" &&
		request.metadata.cardContent !==
			(parsed.data.preview?.body ?? request.prompt)
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"This wording changed. The agent must revise the source draft and request a fresh review before this action can run.",
		);
	// The owner may narrow a delegation's scope sentence; it is their own grant.
	const scope =
		option.effect.kind === "delegate_work"
			? typeof metadata.editedBody === "string"
				? metadata.editedBody
				: parsed.data.preview?.body
			: undefined;
	if (
		option.effect.kind !== "delegate_work" &&
		(metadata.feedbackSignal === "edited" ||
			(typeof metadata.editedBody === "string" &&
				metadata.editedBody !==
					(parsed.data.preview?.body ?? parsed.data.recommendation)))
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"An edited proposal needs a new reviewed decision before execution",
		);
	if (
		!input.resolvesRequest ||
		(option.intent !== "approve" &&
			!(
				option.intent === "reject" &&
				(option.effect.kind === "file_request" ||
					option.effect.kind === "cancel_work" ||
					(option.effect.kind === "settle_waiting_check" &&
						option.effect.action === "send_back"))
			)) ||
		input.responseKind !==
			(request.kind === "input" ? "input_provided" : "answer")
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"An effect requires an explicit approval of the reviewed proposal",
		);
	if (
		await hasWorkInteractionDecisionEffect(context.db, {
			orgId: input.orgId,
			interactionId: request.id,
		})
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"This action already started. Check its saved receipt before creating a new decision",
		);
	const reviewedThrough = input.metadata?.reviewedChangesThrough;
	const changed = await recheckDecisionAction(
		context.db,
		request,
		undefined,
		typeof reviewedThrough === "string" ? reviewedThrough : undefined,
	);
	if (changed) throw staleDecisionError(changed);
	const started = await respondToWorkInteraction(context.db, {
		...input,
		id: crypto.randomUUID(),
		now: new Date().toISOString(),
		body: "Decision action started; result pending.",
		resolvesRequest: false,
		metadata: {
			source: "decision-effect",
			decisionEffect: { kind: option.effect.kind, status: "started" },
		},
	});
	try {
		const receipt = await dispatchDecisionCardEffect(
			context,
			option.effect,
			request.id,
			parsed.data.proposal,
			delegated?.receipt.ownerId ?? input.responder.id,
			scope,
		);
		return {
			...input,
			expectedVersion: started.resolvedRequestVersion,
			metadata: {
				...metadata,
				decisionEffect: toJsonRecord({ ...receipt, status: "succeeded" }),
			},
		};
	} catch (error) {
		await respondToWorkInteraction(context.db, {
			...input,
			id: crypto.randomUUID(),
			now: new Date().toISOString(),
			expectedVersion: started.resolvedRequestVersion,
			resolvesRequest: false,
			body: "Decision action did not return a confirmed result. Check the target before retrying.",
			metadata: {
				source: "decision-effect",
				decisionEffect: { kind: option.effect.kind, status: "unconfirmed" },
			},
		});
		throw error;
	}
}
