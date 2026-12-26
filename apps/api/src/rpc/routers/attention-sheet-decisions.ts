import { call, type ORPCErrorConstructorMap } from "@orpc/server";
import { announceRevisionChange } from "@tedix/db/core-store/work-change";
import type { attentionContract } from "@tedix/api-contract/contracts/attention";
import type {
	DeckCard,
	DecideDeckCardInputSchema,
} from "@tedix/api-contract/schemas/attention";
import type { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	cardsFromSheet,
	rowWrite,
} from "@tedix/api-contract/utils/card-review-sheet";
import {
	factoryVerdictLearning,
	verdictCells,
} from "@tedix/api-contract/utils/card-review";
import { osWorkspaceScheduleProcedures } from "./os-workspace-schedules";
import { osWorkspacesContractRouter } from "./os-workspaces";
import {
	rowReviewResultMetadata,
	rowReviewSpec,
	rowReviewSummary,
	rowReviewWrites,
} from "@tedix/api-contract/utils/row-review";
import type * as z from "zod";
import { recordObservedLearningInteraction } from "../../services/learning-interaction-recorder";
import { requireOrgId } from "../org-scope";
import type { BaseContext } from "../orpc";
import { workInteractionsContractRouter } from "./work-interactions";

type Decision = z.infer<typeof DecideDeckCardInputSchema>;
type DecisionErrors = ORPCErrorConstructorMap<
	(typeof attentionContract.decideDeckCard)["~orpc"]["errorMap"]
>;

export async function decideFactoryCard(
	context: BaseContext,
	input: Extract<
		Decision,
		{ kind: "factory" | "factory_changes" | "factory_restore" }
	>,
	card: DeckCard,
	config: z.infer<typeof DecisionDeckConfigSchema>,
	errors: Pick<DecisionErrors, "BAD_REQUEST" | "CONFLICT">,
) {
	const cardId = card.id;
	if (!card.factory)
		throw errors.BAD_REQUEST({ message: "Card is not a factory card" });
	const source = config.factorySources[card.factory.sourceIndex];
	if (!source) throw errors.CONFLICT({ message: "Factory source changed" });
	const detail = await call(
		osWorkspacesContractRouter.outputs.get,
		{ outputId: card.factory.outputId },
		{ context },
	);
	if (
		detail.currentRevision.revision !== input.expectedRevision ||
		detail.currentRevision.content.kind !== "sheet"
	)
		throw errors.CONFLICT({
			message: "Factory sheet changed; reload before deciding",
		});
	const parsed = cardsFromSheet({
		source,
		sourceIndex: card.factory.sourceIndex,
		outputId: card.factory.outputId,
		sheetTitle: detail.output.title,
		runCreatedAt: detail.output.createdAt,
		body: detail.currentRevision.content,
	});
	if ("missing" in parsed)
		throw errors.CONFLICT({
			message: "Configured card columns are missing",
		});
	const original = parsed.cards.find(
		(candidate) => candidate.rowIndex === card.factory!.rowIndex,
	);
	if (!original) throw errors.CONFLICT({ message: "Factory card changed" });
	if (input.kind === "factory_changes") {
		if (!source.run?.skillId || !source.columns.draft)
			throw errors.BAD_REQUEST({
				message:
					"Link this source's writing skill and draft column before requesting changes",
			});
		// A run of the source skill itself rewrites the draft: the sheet is
		// derived from the reviewer's delegated sources, which only that
		// skill's own runs may read and write.
		const started = await call(
			osWorkspaceScheduleProcedures.runNow,
			{
				workspaceId: source.workspaceId,
				skillId: source.run.skillId,
				params: {
					revise: {
						cardSheetId: original.outputId,
						row: original.rowIndex,
						draftColumn: source.columns.draft,
						instruction: input.instruction,
						expectedRevision: input.expectedRevision,
					},
				},
				idempotencyKey: crypto.randomUUID(),
			},
			{ context },
		);
		if (started.status === "needs_access")
			throw errors.BAD_REQUEST({
				message: `Allow this factory to use your ${started.providerName ?? "account"} first, then ask again`,
			});
		await recordObservedLearningInteraction(context, {
			organizationId: requireOrgId(context),
			clientEventId: `factory-revision-request:${started.runId}`,
			eventKind: "answered",
			surface: "decision_capture",
			targetType: "output",
			targetId: original.outputId,
			runId: started.runId,
			metadata: {
				schema: "tedix.factory-card-change.v1",
				cardId,
				rowIndex: original.rowIndex,
				sourceColumn: source.columns.source,
				sourceText: original.sourceText,
				draftColumn: source.columns.draft,
				instruction: input.instruction,
				before: original.draft,
				sourceRevision: input.expectedRevision,
				skillId: source.run.skillId,
			},
		});
		announceRevisionChange(requireOrgId(context));
		return { saved: true as const, cardId };
	}
	if (input.kind === "factory_restore") {
		if (!source.columns.draft)
			throw errors.BAD_REQUEST({
				message: "This source has no draft column",
			});
		const past = await call(
			osWorkspacesContractRouter.outputs.history,
			{ outputId: original.outputId, revision: input.restoreRevision },
			{ context },
		);
		const revision = past.revisions[0];
		if (!revision || revision.content?.kind !== "sheet")
			throw errors.BAD_REQUEST({
				message: "That card version is unavailable",
			});
		const oldCards = cardsFromSheet({
			source,
			sourceIndex: card.factory.sourceIndex,
			outputId: original.outputId,
			sheetTitle: detail.output.title,
			runCreatedAt: detail.output.createdAt,
			body: revision.content,
		});
		const old =
			"missing" in oldCards
				? null
				: oldCards.cards.find(
						(candidate) =>
							candidate.rowIndex === original.rowIndex &&
							candidate.number === original.number &&
							candidate.sourceText === original.sourceText,
					);
		if (!old)
			throw errors.CONFLICT({
				message:
					"The source row changed; restore the draft from its source history",
			});
		const range = rowWrite(detail.currentRevision.content, original.rowIndex, {
			[source.columns.draft]: old.draft,
		});
		await call(
			osWorkspacesContractRouter.outputs.setSheetRange,
			{
				outputId: original.outputId,
				startRow: original.rowIndex,
				...range,
				expectedRevision: input.expectedRevision,
				note: `Restore card ${original.number} draft from version ${input.restoreRevision}`,
			},
			{ context },
		);
		await recordObservedLearningInteraction(context, {
			organizationId: requireOrgId(context),
			clientEventId: `factory-card-restore:${original.outputId}:${original.rowIndex}:${input.expectedRevision}`,
			eventKind: "edited",
			surface: "decision_capture",
			targetType: "output",
			targetId: original.outputId,
			metadata: {
				cardId,
				before: original.draft,
				after: old.draft,
				cause: "restore",
				restoreRevision: input.restoreRevision,
			},
		});
		return { saved: true as const, cardId };
	}
	const range = rowWrite(
		detail.currentRevision.content,
		original.rowIndex,
		verdictCells(source, original, {
			kind: input.verdict,
			reason: input.reason,
		}),
	);
	const result = await call(
		osWorkspacesContractRouter.outputs.setSheetRange,
		{
			outputId: card.factory.outputId,
			startRow: original.rowIndex,
			...range,
			expectedRevision: input.expectedRevision,
			note: `Card review: card ${original.number} marked ${input.verdict.replace("_", " ")}`,
		},
		{ context },
	);
	await recordObservedLearningInteraction(context, {
		organizationId: requireOrgId(context),
		clientEventId: `factory-verdict:${result.revision.id}:${original.rowIndex}`,
		eventKind: input.verdict === "not_useful" ? "rejected" : "accepted",
		surface: "decision_deck",
		targetType: "output",
		targetId: original.outputId,
		metadata: {
			...factoryVerdictLearning(source, original, input.reason),
			decisionChoice: input.verdict,
			cardId: card.id,
			cardTitle: card.label.slice(0, 500),
			cardSummary: (original.why || original.sourceText || card.label).slice(
				0,
				2000,
			),
			rowIndex: original.rowIndex,
			reason: input.reason,
		},
	});
	return { saved: true as const, cardId: input.cardId };
}

export async function decideRowReviewCard(
	context: BaseContext,
	input: Extract<Decision, { kind: "row_review" }>,
	card: DeckCard,
	errors: Pick<DecisionErrors, "BAD_REQUEST" | "CONFLICT">,
) {
	const request = card.interaction?.request;
	const spec = request ? rowReviewSpec(request.metadata) : null;
	if (!request || !spec)
		throw errors.BAD_REQUEST({
			message: "This card carries no sheet rows to review",
		});
	if (request.version !== input.expectedRequestVersion)
		throw errors.CONFLICT({
			message: "This decision changed; reload the card",
		});
	const detail = await call(
		osWorkspacesContractRouter.outputs.get,
		{ outputId: spec.sheet.outputId },
		{ context },
	);
	if (
		detail.currentRevision.revision !== spec.sheet.revision ||
		detail.currentRevision.content.kind !== "sheet"
	)
		throw errors.CONFLICT({
			message: "The sheet changed; reload the card before answering",
		});
	if (detail.output.title !== spec.sheet.title)
		throw errors.CONFLICT({
			message: "The sheet identity changed; reload the card before answering",
		});
	const sheet = detail.currentRevision.content;
	let writes: ReturnType<typeof rowReviewWrites>;
	try {
		writes = rowReviewWrites(sheet, spec, input.verdicts);
	} catch (error) {
		throw errors.BAD_REQUEST({
			message:
				error instanceof Error ? error.message : "The row answers are invalid",
		});
	}
	const summary = rowReviewSummary(input.verdicts);
	const responseKind = request.kind === "input" ? "input_provided" : "answer";
	await call(
		workInteractionsContractRouter.respond,
		{
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind,
			body: "Row review write started.",
			resolvesRequest: false,
			metadata: {
				schema: "tedix.row-review-result.v1",
				status: "started",
				source: "decision_deck",
			},
		},
		{ context },
	);
	const written = await call(
		osWorkspacesContractRouter.outputs.setSheetRange,
		{
			outputId: spec.sheet.outputId,
			...writes[0]!,
			expectedRevision: spec.sheet.revision,
			note: `Row review: ${summary}`,
		},
		{ context },
	);
	await call(
		workInteractionsContractRouter.respond,
		{
			requestId: request.id,
			expectedRequestVersion: request.version + 1,
			responseKind,
			body: `${summary} — written back to "${spec.sheet.title}".`,
			resolvesRequest: true,
			metadata: rowReviewResultMetadata({
				sheetOutputId: spec.sheet.outputId,
				revision: written.revision.revision,
				revisionId: written.revision.id,
				verdicts: input.verdicts,
				source: "decision_deck",
			}),
		},
		{ context },
	);
	await recordObservedLearningInteraction(context, {
		organizationId: requireOrgId(context),
		clientEventId: `row-review:${written.revision.id}:${request.id}`,
		eventKind: input.verdicts.some((verdict) => verdict.verdict === "corrected")
			? "edited"
			: "accepted",
		surface: "decision_deck",
		targetType: "work_interaction",
		targetId: request.id,
		metadata: {
			decisionClass: "row_review",
			decisionChoice: "row_review",
			cardId: card.id,
			cardTitle: card.label.slice(0, 500),
			rows: spec.rows.length,
			corrected: input.verdicts.filter(
				(verdict) => verdict.verdict === "corrected",
			).length,
			sheetOutputId: spec.sheet.outputId,
		},
	});
	return { saved: true as const, cardId: request.id };
}
