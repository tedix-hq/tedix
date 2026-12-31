import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { RowReviewSpecSchema } from "@tedix/api-contract/schemas/os-row-review";
import { NativeProviderApprovalMetadataSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
import type { CreateWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import { sourceInteractionDeadline } from "@tedix/api-contract/utils/deck-ask";
import { defaultDecisionExpiry } from "@tedix/api-contract/utils/decision-expiry";
import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import { isWorkAttemptCurrentAndLive } from "@tedix/db/queries/work-items/attempt-liveness";
import { LANE_DELEGATION_SOURCE } from "@tedix/db/queries/work-items/lane-delegation-requests";
import type * as z from "zod";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import type { InteractionRow } from "./work-interactions-shared";

type CreateInput = z.output<typeof CreateWorkInteractionInputSchema>;

export function normalizeCreateInput(input: CreateInput): CreateInput {
	return {
		...input,
		// Agents write session-question subjects in Markdown; every caller,
		// whatever its CLI version, stores the plain line.
		subject:
			input.metadata?.schema === "tedix.decision-capture.v1"
				? markdownLineToPlainText(input.subject) || input.subject
				: input.subject,
		dueAt: sourceInteractionDeadline(input.dueAt, input.metadata) ?? undefined,
	};
}

export function validateCreationMetadata(input: CreateInput) {
	const {
		ownershipRoute: _untrustedOwnershipRoute,
		delegatedApproval: _untrustedDelegatedApproval,
		curation: _untrustedCuration,
		internalRouting: _untrustedRouting,
		blockerRouting: _untrustedBlockerRouting,
		leadQuestionOwner: _untrustedLeadOwner,
		returnedFromLead: _untrustedReturn,
		createGate: _untrustedGate,
		connectionAccess: _untrustedConnectionAccess,
		questionGroupId: _untrustedQuestionGroup,
		questionGroupUserId: _untrustedQuestionRecipient,
		questionGroupKey: _untrustedQuestionGroupKey,
		...creationMetadata
	} = input.metadata ?? {};
	if (input.metadata?.schema === "tedix.row-review.v1") {
		if (!RowReviewSpecSchema.safeParse(input.metadata.rowReview).success)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"A row-review card needs a valid metadata.rowReview spec",
			);
		if (input.kind !== "question" && input.kind !== "input")
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"A row-review card must be a question or input request",
			);
		if (
			input.metadata.decisionSources !== undefined ||
			input.metadata.decisionDeck !== undefined
		)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"A row-review card uses its sheet revision as its decision-source fence",
			);
	}
	return creationMetadata;
}

export function validateCreationTiming(
	input: CreateInput,
	requestedAt: string,
	targetType: CreateInput["requestedFrom"]["type"],
	gateExpiresAt: string | undefined,
) {
	const decision = DecisionEnvelopeSchema.safeParse(
		input.metadata?.decisionDeck,
	).data;
	const expiresAt =
		input.metadata?.source !== LANE_DELEGATION_SOURCE &&
		targetType === "user" &&
		(decision !== undefined ||
			typeof input.metadata?.decisionClass === "string")
			? defaultDecisionExpiry({
					classId:
						decision?.classId ??
						(typeof input.metadata?.decisionClass === "string"
							? input.metadata.decisionClass
							: undefined),
					kind: decision?.kind ?? input.kind,
					now: requestedAt,
					dueAt: input.dueAt,
					expiresAt: input.expiresAt ?? gateExpiresAt ?? decision?.expiresAt,
				})
			: (input.expiresAt ?? gateExpiresAt);
	if (input.dueAt !== undefined && input.dueAt <= requestedAt) {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"Work interaction due time must be in the future",
		);
	}
	if (expiresAt !== undefined && expiresAt <= requestedAt) {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"Work interaction expiry must be in the future",
		);
	}
	if (
		input.dueAt &&
		expiresAt &&
		Date.parse(expiresAt) < Date.parse(input.dueAt)
	) {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"Work interaction expiry cannot precede its due time",
		);
	}
	return { decision, expiresAt };
}

export async function validateNativeProviderApproval(
	db: BaseContext["db"],
	{
		orgId,
		workItemId,
		metadata,
		requestedAt,
		expiresAt,
	}: {
		orgId: string;
		workItemId: string | undefined;
		metadata: unknown;
		requestedAt: string;
		expiresAt: string | undefined;
	},
) {
	const parsed = NativeProviderApprovalMetadataSchema.safeParse(metadata);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const field = [
			"metadata",
			"nativeProviderApproval",
			...(issue?.path ?? []),
		];
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			`Invalid nativeProviderApproval metadata at ${field.join(".")}: ${issue?.message ?? "invalid"}`,
		);
	}
	const approval = parsed.data;
	if (!workItemId || workItemId !== approval.workItemId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Native provider approval must be scoped to its exact Work Item",
		);
	if (approval.expiresAt <= requestedAt)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Native provider approval expiry must be in the future",
		);
	const active = await isWorkAttemptCurrentAndLive(db, {
		orgId,
		workItemId: approval.workItemId,
		attemptId: approval.attemptId,
		at: requestedAt,
	});
	if (!active)
		throw createError(
			ErrorCodes.CONFLICT,
			"Native provider approval requires a live, current Attempt",
		);
	return !expiresAt || approval.expiresAt < expiresAt
		? approval.expiresAt
		: expiresAt;
}

export function queueCapturedTurnAttention(
	context: BaseContext,
	created: InteractionRow,
	schema: unknown,
) {
	// A captured agent turn learns after the response whether it needs
	// its user (and what, in one line).
	if (
		context.waitUntil &&
		created.kind === "question" &&
		created.targetType === "user" &&
		schema === "tedix.decision-capture.v1"
	)
		context.waitUntil(
			import("./agent-turn-attention")
				.then(({ annotateAgentTurnAttention }) =>
					annotateAgentTurnAttention(context, created),
				)
				.catch((error: unknown) =>
					console.warn("agent-turn attention failed", {
						requestId: created.id,
						exception: safeExceptionTopology(error),
					}),
				),
		);
}

export function queueInteractionPush(
	context: BaseContext,
	created: InteractionRow,
) {
	if (created.targetType === "user" && created.targetId) {
		const targetId = created.targetId;
		const push = import("../../services/work-coding-push")
			.then(({ deliverWorkInteractionPush }) =>
				deliverWorkInteractionPush(context, {
					id: created.id,
					orgId: created.orgId,
					workItemId: created.workItemId,
					projectId: created.projectId,
					targetType: "user",
					targetId,
					metadata: created.metadata,
				}),
			)
			.catch((error: unknown) =>
				console.warn("[work-interaction] web push failed", {
					requestId: created.id,
					exception: safeExceptionTopology(error),
				}),
			);
		context.waitUntil?.(push);
	}
}
