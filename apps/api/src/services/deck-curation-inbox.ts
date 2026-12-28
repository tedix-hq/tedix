import type * as z from "zod";
import {
	DeckCurationStateSchema,
	type DeckCurationScopeSchema,
} from "@tedix/api-contract/schemas/deck-curation";
import {
	DeckCuratorRankerConfigSchema,
	type DeckRankSignal,
} from "@tedix/api-contract/schemas/deck-curator";
import { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import {
	retrieveDeckExamples,
	deckRankSignal,
} from "@tedix/api-contract/utils/deck-curator";
import { reserveDeckRankingBudget } from "@tedix/db/queries/deck-curator-budget";
import { listCardRevisions } from "@tedix/db/queries/work-items/card-revisions";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import {
	listedRequest,
	requestOutput,
} from "../rpc/routers/work-interactions-shared";
import { cardOriginalBody } from "./card-revisions";
import { deckCurationAccess } from "./deck-curation-access";
import { appendCuration, criticalDeckRequest } from "./deck-curation-card";
import { runDecisionCardCopyModel } from "./decision-card-copy-model";

type Scope = z.infer<typeof DeckCurationScopeSchema>;

export async function curationInbox(
	context: Pick<BaseContext, "db">,
	{ orgId, recipientId }: { orgId: string; recipientId: string },
) {
	const observedAt = new Date().toISOString();
	const rows = await listWorkInteractionInbox(context.db, {
		orgId,
		targetType: "user",
		targetId: recipientId,
		states: ["open"],
		limit: 200,
		observedAt,
		excludeSessionCapture: true,
	});
	return {
		items: rows.data.map((r) =>
			WorkInteractionInboxRowSchema.parse({
				request: listedRequest(requestOutput(r.request)),
				effectiveState: r.effectiveState,
				canRespond: false,
				canCancel: false,
				workItem: r.workItem?.id
					? {
							id: r.workItem.id,
							title: r.workItem.title,
							projectId: r.workItem.projectId,
						}
					: null,
				responseCount: r.responseCount,
			}),
		),
		complete: !rows.hasMore,
		observedAt,
	};
}

export async function rankCurationInbox(context: BaseContext, scope: Scope) {
	const { orgId, actor, grant, policy } = await deckCurationAccess(
		context,
		scope,
	);
	const inbox = await curationInbox(context, {
		orgId,
		recipientId: scope.recipientId,
	});
	if (!inbox.complete)
		throw createError(ErrorCodes.CONFLICT, "Curation inbox is incomplete");
	const config = DeckCuratorRankerConfigSchema.parse(
		policy.deckCuratorRanker ?? {},
	);
	const signals: DeckRankSignal[] = [];
	let reservedMicros = 0;
	const deadline = Date.now() + config.runTimeoutMs;
	for (const item of inbox.items) {
		const request = await getWorkInteraction(context.db, {
			orgId,
			interactionId: item.request.id,
		});
		if (!request || request.status !== "open")
			throw createError(ErrorCodes.CONFLICT, "Ranking source changed");
		const examples = retrieveDeckExamples(
			{ title: request.subject, summary: cardOriginalBody(request) },
			grant.examples,
			inbox.items.map((r) => ({ id: r.request.id, title: r.request.subject })),
		);
		const retained = (reason: DeckRankSignal["reason"]) =>
			signals.push({
				cardId: request.id,
				label: null,
				penalty: 0,
				reason,
				exampleIds: [],
			});
		if (criticalDeckRequest(request)) {
			retained("critical");
			continue;
		}
		if (
			scope.skipRevisedSince &&
			(await listCardRevisions(context.db, orgId, request.id)).some(
				(r) => r.createdAt >= scope.skipRevisedSince!,
			)
		) {
			retained("recently_revised");
			continue;
		}
		if (!config.enabled) {
			retained("disabled");
			continue;
		}
		if (examples.length !== 8) {
			retained("insufficient_examples");
			continue;
		}
		if (Date.now() >= deadline) {
			retained("time_budget");
			continue;
		}
		if (
			reservedMicros + config.perCardReservationMicros >
				config.perRunReservationMicros ||
			!(await reserveDeckRankingBudget(context.db, {
				organizationId: orgId,
				amountMicros: config.perCardReservationMicros,
				dailyLimitMicros: config.dailyReservationMicros,
			}))
		) {
			retained("budget_exhausted");
			continue;
		}
		reservedMicros += config.perCardReservationMicros;
		const text = await runDecisionCardCopyModel(
			context,
			JSON.stringify({
				title: request.subject,
				summary: cardOriginalBody(request).slice(0, 2000),
				examples: examples.map(({ title, summary, label }) => ({
					title,
					summary,
					label,
				})),
			}),
			{
				orgId,
				source: "deck_curator_rank",
				model: config.model,
				maxTokens: 128,
				timeoutMs: Math.max(
					1,
					Math.min(config.timeoutMs, deadline - Date.now()),
				),
				system: config.instructions,
				rewriteInstruction: "Return the final JSON label only. /no_think",
			},
		);
		const signal = deckRankSignal(request.id, text, examples, config);
		signals.push(signal);
		if (signal.label) {
			const state = DeckCurationStateSchema.parse({
				schema: "tedix.deck-curation.v1",
				status: "open",
				successorId: null,
				penalty: signal.penalty,
				reason: signal.reason,
				evidenceRefs: examples.map((e) => e.evidenceRef),
				model: config.model,
				exampleIds: signal.exampleIds,
			});
			await appendCuration(context, {
				orgId,
				actor,
				request,
				expectedRevision: Number(request.metadata.cardRevision ?? 0),
				body: cardOriginalBody(request),
				state,
				skipRevisedSince: scope.skipRevisedSince,
			});
		}
	}
	return { signals, reservedMicros };
}
