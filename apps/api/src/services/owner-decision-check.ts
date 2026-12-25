import type * as z from "zod";
import {
	type OwnerDecisionCheckInputSchema,
	OwnerDecisionCheckGrantSchema,
	type SetOwnerDecisionCheckGrantInputSchema,
} from "@tedix/api-contract/schemas/attention";
import {
	OS_PREFERENCES_NAMESPACE,
	OsUserPreferencesSchema,
} from "@tedix/api-contract/schemas/user-settings";
import { projectDeckCards } from "@tedix/api-contract/utils/deck-projection";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import {
	getUserConfig,
	upsertUserConfig,
} from "@tedix/db/queries/user-configs";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { getWorkAttemptRepositoryAdmission } from "@tedix/db/queries/work-items/attempt-repository";
import { isWorkAttemptCurrentAndLive } from "@tedix/db/queries/work-items/attempt-liveness";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { listWorkInteractionRecipientStates } from "@tedix/db/queries/work-items/interaction-reads";
import { requireOrgId } from "../rpc/org-scope";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { readInteractionInbox } from "../rpc/routers/work-interactions-inbox-projection";
import { verifiedExternalAgent } from "../rpc/routers/work-items-external-agent-session";
import { verifiedActiveWorkActor } from "../rpc/routers/work-items-principal";
import { readRecipientDeckConfig } from "./attention-deck-config";
import { readDecisionLearning } from "./decision-learning";

type CheckInput = z.infer<typeof OwnerDecisionCheckInputSchema>;

function denied() {
	return createError(
		ErrorCodes.FORBIDDEN,
		"An owner designation and the current independent Check Attempt are required",
	);
}

async function currentCheckOwner(
	context: BaseContext,
	orgId: string,
	checkWorkItemId: string,
) {
	const check = await getWorkItemById(context.db, checkWorkItemId, orgId);
	if (
		check?.disposition !== "accepted" ||
		check.metadata?.reviewStep !== "check" ||
		!check.reviewOfWorkItemId ||
		check.accountableOwnerType !== "user"
	)
		throw denied();
	const original = await getWorkItemById(
		context.db,
		check.reviewOfWorkItemId,
		orgId,
	);
	if (
		original?.reviewWorkItemId !== check.id ||
		original.disposition !== "accepted" ||
		original.accountableOwnerType !== "user" ||
		original.accountableOwnerId !== check.accountableOwnerId ||
		!original.accountableOwnerId
	)
		throw denied();
	return original.accountableOwnerId;
}

function grantKey(orgId: string, userId: string, input: CheckInput) {
	return {
		userId,
		namespace: "attention.owner-decision-check",
		key: `${orgId}:${input.checkWorkItemId}:${input.attemptId}`,
	};
}

export async function setOwnerDecisionCheckGrant(
	context: BaseContext,
	input: z.infer<typeof SetOwnerDecisionCheckGrantInputSchema>,
) {
	const orgId = requireOrgId(context);
	const actor = await verifiedActiveWorkActor(context, orgId);
	const ownerSubject = context.user?.sub;
	if (
		actor.type !== "user" ||
		!ownerSubject ||
		actor.id !==
			(await currentCheckOwner(context, orgId, input.checkWorkItemId)) ||
		!(await isWorkAttemptCurrentAndLive(context.db, {
			orgId,
			workItemId: input.checkWorkItemId,
			attemptId: input.attemptId,
		}))
	)
		throw denied();
	if (input.grant) {
		const [cards] = await Promise.all([
			listWorkInteractionRecipientStates(context.db, {
				orgId,
				recipientUserId: actor.id,
				interactionIds: input.grant.cardIds,
			}),
			readRecipientDeckConfig(context, ownerSubject, input.grant.gadgetId),
		]);
		if (cards.length !== input.grant.cardIds.length) throw denied();
	}
	await upsertUserConfig(context.db, {
		...grantKey(orgId, actor.id, input),
		value: {
			grant: input.grant,
			ownerSubject,
			revisionToken: crypto.randomUUID(),
		},
	});
	return { granted: input.grant !== null };
}

export async function verifyOwnerDecisionCards(
	context: BaseContext,
	input: CheckInput,
) {
	const orgId = requireOrgId(context);
	const agent = await verifiedExternalAgent(context, orgId);
	if (!agent || agent.ownerBound) throw denied();
	const requireAttempt = async () => {
		try {
			const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
				orgId,
				workItemId: input.checkWorkItemId,
				attemptId: input.attemptId,
				executor: agent.executor,
				sessionId: agent.executor.sessionId,
				externalSessionKey: agent.externalSessionKey,
			});
			if (
				attempt.outcome !== null ||
				!(await getWorkAttemptRepositoryAdmission(context.db, attempt))
			)
				throw denied();
		} catch (error) {
			if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
				throw denied();
			throw error;
		}
	};
	await requireAttempt();
	const ownerId = await currentCheckOwner(
		context,
		orgId,
		input.checkWorkItemId,
	);
	const key = grantKey(orgId, ownerId, input);
	const [owner, stored] = await Promise.all([
		getMemberByCanonicalUserId(context.db, orgId, ownerId),
		getUserConfig(context.db, key),
	]);
	const grant = OwnerDecisionCheckGrantSchema.safeParse(stored?.value.grant);
	const ownerSubject = stored?.value.ownerSubject;
	if (
		owner?.status !== "active" ||
		owner.kind !== "human" ||
		typeof ownerSubject !== "string" ||
		(ownerSubject !== owner.descopeUserId && ownerSubject !== ownerId) ||
		!grant.success ||
		typeof stored?.value.revisionToken !== "string"
	)
		throw denied();

	const { gadgetId, cardIds } = grant.data;
	const now = new Date();
	const observedAt = now.toISOString();
	const [deck, preferences, model, inbox] = await Promise.all([
		readRecipientDeckConfig(context, ownerSubject, gadgetId),
		getUserConfig(context.db, {
			userId: ownerId,
			namespace: OS_PREFERENCES_NAMESPACE,
			key: orgId,
		}),
		readDecisionLearning(context.db, orgId, ownerSubject, now),
		readInteractionInbox(
			context,
			{ states: ["open"], limit: cardIds.length },
			{ type: "user", id: ownerId },
			observedAt,
			cardIds,
			true,
		),
	]);
	if (inbox.hasMore)
		throw createError(
			ErrorCodes.CONFLICT,
			"Owner inbox verification is incomplete",
		);
	const timeZone =
		OsUserPreferencesSchema.safeParse(preferences?.value).data?.timezone ??
		"UTC";
	// Interaction IDs are disjoint from factory and approval IDs. The canonical
	// projection tests their membership before ranking or preparing display copy.
	const decisions = new Set(
		projectDeckCards({
			requests: inbox.data.filter(
				(row) =>
					!deck.projectId ||
					row.request.projectId === deck.projectId ||
					row.workItem?.projectId === deck.projectId,
			),
			work: [],
			runtime: [],
			model,
			now,
			timeZone,
			routing: deck.routing,
			staleDraftHours: deck.staleDraftHours,
			deferRanking: true,
		}).map((card) => card.id),
	);
	const visible = new Map(
		inbox.data.map(({ request }) => [request.id, request.version]),
	);
	const [cards, currentGrant, currentOwnerId] = await Promise.all([
		listWorkInteractionRecipientStates(context.db, {
			orgId,
			recipientUserId: ownerId,
			interactionIds: cardIds,
		}),
		getUserConfig(context.db, key),
		currentCheckOwner(context, orgId, input.checkWorkItemId),
		requireAttempt(),
	]);
	if (
		currentOwnerId !== ownerId ||
		currentGrant?.value.revisionToken !== stored.value.revisionToken
	)
		throw denied();
	const states = new Map(cards.map((card) => [card.id, card]));
	return {
		gadgetId,
		observedAt,
		cards: cardIds.map((id) => {
			const card = states.get(id);
			const inboxVersion = visible.get(id);
			if (inboxVersion !== undefined && inboxVersion !== card?.version)
				throw createError(
					ErrorCodes.CONFLICT,
					"A designated card changed during verification",
				);
			const state =
				card?.status === "open" &&
				card.expiresAt &&
				card.expiresAt <= observedAt
					? "expired"
					: (card?.status ?? null);
			return {
				id,
				state,
				version: card?.version ?? null,
				inOpenInbox: visible.has(id),
				inDecisions: decisions.has(id),
			};
		}),
	};
}
