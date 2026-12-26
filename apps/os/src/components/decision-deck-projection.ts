import { laneApprovalTitle } from "@tedix/api-contract/utils/lane-runner-asker";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { notUsefulAnswer } from "@/lib/decision-outcome";
import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import {
	rankDeckCard,
	compareDecisionFreshness,
	deckCardPriorityInput,
} from "@tedix/api-contract/utils/deck-card-ranking";
import { proposalsMissingDetails } from "@tedix/api-contract/utils/proposal-digest";
import { isCriticalDeckCard } from "@tedix/api-contract/utils/deck-curator";
import { deckPriority } from "@tedix/api-contract/utils/deck-priority";
import { factoryCardDeadline } from "@tedix/api-contract/utils/card-schedule";
import { routeFactoryCard } from "@tedix/api-contract/utils/card-review";
import {
	deckAsk,
	isUrgentRuntimeApproval,
} from "@tedix/api-contract/utils/deck-ask";
import { decisionCardFallbackTitle } from "@tedix/api-contract/utils/decision-card-copy";
import { decisionEnvelope } from "@/lib/decision-deck";
import { clearPresentation, questionHeading } from "@/lib/decision-question";
import { interactionCardKind } from "@/lib/interaction-card-kind";
import { decisionCaptureSummary } from "@/lib/work-interaction-display";
import type { CardOrigin } from "@/lib/card-source-filter";
import type { useDecisionInbox } from "@/lib/use-decision-inbox";

export function projectDecisionDeck({
	config,
	mode,
	decisions,
	history,
	learningModel,
	now,
	timeZone,
}: {
	config: DecisionDeckConfig;
	mode: string;
	decisions: Pick<
		ReturnType<typeof useDecisionInbox>,
		"requests" | "work" | "factoryCards" | "factoryWaiting"
	> & {
		approvals: Pick<ReturnType<typeof useDecisionInbox>["approvals"], "data">;
	};
	history: ReturnType<typeof useDecisionInbox>["requests"];
	learningModel: DecisionLearningModel | undefined;
	now: Date;
	timeZone: string | undefined;
}) {
	const practiceMode = mode === "practice";
	const approvals = decisions.approvals;
	const ask = (card: Parameters<typeof deckAsk>[0]) =>
		deckAsk(card, now, {
			timeZone,
			staleDraftHours: config.staleDraftHours ?? 24,
		});
	// The Waiting list is one overview: the Deck's own open cards plus every
	// open factory card, including ones routing keeps out of the decide queue.
	const browsing = mode === "waiting";
	const rows = practiceMode
		? config.examples.map((decision, i) => ({
				id: `example:${i}`,
				requestedAt: undefined,
				kind: decision.kind,
				label: decision.proposal,
				project: "Examples",
				urgency: "later",
				decision,
				row: undefined,
				sourceLabel: "Example",
				costOfWaiting: null as string | null,
				...ask({ kind: decision.kind, decision }),
			}))
		: [
				...(mode === "decide" || browsing
					? (browsing ? decisions.factoryWaiting : decisions.factoryCards).map(
							(card) => ({
								id: `factory:${card.key}`,
								requestedAt: card.runCreatedAt,
								dueAt: factoryCardDeadline(card),
								kind: "decision",
								origin: {
									factory: card.sourceLabel,
									workspaceId:
										config.factorySources[card.sourceIndex]?.workspaceId ?? "",
								} satisfies CardOrigin,
								label: card.action || card.why || card.sourceText,
								project:
									config.factorySources[card.sourceIndex]?.run?.workProjectId ??
									"Unfiled",
								urgency: "later",
								decision: null,
								row: undefined,
								sourceLabel: card.sourceLabel,
								costOfWaiting: card.timing || null,
								...ask({
									kind: "decision",
									factory: card,
									dueAt: factoryCardDeadline(card),
									requestedAt: card.runCreatedAt,
								}),
							}),
						)
					: []),
				...(mode === "history"
					? history.filter(
							(row) =>
								row.effectiveState === "resolved" ||
								row.effectiveState === "expired" ||
								notUsefulAnswer(row.request.metadata) !== null,
						)
					: decisions.requests
				).map((row) => {
					const original = decisionEnvelope(row.request.metadata);
					const decision =
						original?.classId === "lane-delegation"
							? {
									...original,
									proposal:
										laneApprovalTitle(row.request.metadata) ??
										original.proposal,
								}
							: original;
					const presentation = clearPresentation(
						row.request.metadata.cardPresentation,
						row.request,
					);
					const metadata = row.request.metadata;
					const cardKind = interactionCardKind(row.request);
					// Deadline cards stored before the title fix read "Review <task
					// name cut at 70 characters>?"; the task's own name replaces it.
					const taskTitle =
						metadata.source === "deadline-decisions" && row.workItem?.title
							? decisionCardFallbackTitle(row.workItem.title)
							: null;
					return {
						id: row.request.id,
						requestedAt: row.request.requestedAt,
						kind: cardKind,
						label:
							decision?.classId === "lane-delegation"
								? decision.proposal
								: (taskTitle ??
									questionHeading(
										row.request.subject,
										row.workItem?.title,
										row.request.prompt,
									)),
						project:
							row.workItem?.projectId ?? row.request.projectId ?? "Unfiled",
						urgency: decisionCaptureSummary(metadata)?.urgency ?? "later",
						decision:
							decision && presentation
								? {
										...decision,
										proposal:
											decision.classId === "lane-delegation"
												? decision.proposal
												: presentation.title,
										preview: decision.preview ?? { body: presentation.body },
										recommendation: presentation.recommendation,
									}
								: decision && taskTitle
									? { ...decision, proposal: taskTitle }
									: decision,
						row,
						objective: row.objective,
						sourceLabel: row.askedBy ?? "Decision capture",
						costOfWaiting: decision?.costOfWaiting ?? null,
						...ask({
							kind: cardKind,
							decision,
							request: row.request,
							workItem: row.workItem,
							dueAt: row.request.dueAt,
							requestedAt: row.request.requestedAt,
						}),
					};
				}),
				...(mode === "decide" || browsing
					? decisions.work.map((row) => ({
							id: `work-approval:${row.proposal.id}`,
							requestedAt: row.proposal.requestedAt,
							kind: "approval",
							label: row.workItem.title,
							project: row.workItem.projectId ?? "Unfiled",
							urgency: row.workItem.priority === "urgent" ? "now" : "later",
							decision: null,
							row: undefined,
							objective: row.objective,
							workApproval: row,
							sourceLabel: "Work",
							costOfWaiting: null,
							...ask({ kind: "approval" }),
						}))
					: []),
				...(!config.projectId && (mode === "decide" || browsing)
					? (approvals.data?.data ?? []).map((approval) => ({
							id: `approval:${approval.id}`,
							requestedAt: approval.createdAt,
							kind: "approval",
							label: approval.description,
							project: "Organization",
							urgency: isUrgentRuntimeApproval(approval) ? "now" : "later",
							decision: null,
							row: undefined,
							sourceLabel: "Approval",
							runtimeApproval: approval,
							costOfWaiting: null,
							...ask({ kind: "approval", runtimeApproval: approval }),
						}))
					: []),
			];
	const rank = (row: (typeof rows)[number]) =>
		rankDeckCard(row, learningModel, now, row.row?.request);
	const factoryPriority = new Map(
		(browsing ? decisions.factoryWaiting : decisions.factoryCards).map(
			(card) => {
				const route = routeFactoryCard(
					card,
					config.routing,
					now,
					learningModel,
				);
				return [
					`factory:${card.key}`,
					{
						policyCritical: route.reason === "critical",
						score: route.score ?? undefined,
					},
				];
			},
		),
	);
	// Critical detection and priority see the same card facts as the server projection.
	const priorityCard = (row: (typeof rows)[number]) => ({
		...(mode === "decide" || browsing
			? {
					kind: row.kind,
					label: row.label,
					decision: row.decision,
					interaction: row.row,
					factory: factoryPriority.get(row.id),
					workApproval: "workApproval" in row ? row.workApproval : undefined,
					runtimeApproval:
						"runtimeApproval" in row ? row.runtimeApproval : undefined,
				}
			: {}),
		dueAt:
			"dueAt" in row && typeof row.dueAt === "string"
				? row.dueAt
				: row.row?.request.dueAt,
		deadline: row.deadline,
		requestedAt: row.requestedAt,
		objective: "objective" in row ? row.objective : undefined,
		score: learningModel?.config.enabled ? rank(row).score : undefined,
	});
	const ranked = rows.map((row) => {
		const card = priorityCard(row);
		return {
			...row,
			missingDetails: row.row ? proposalsMissingDetails(row.row.request) : null,
			priority: deckPriority(
				deckCardPriorityInput(card, isCriticalDeckCard(card)),
				now,
				timeZone,
			),
		};
	});
	const cards = new Map(ranked.map((row) => [row, priorityCard(row)]));
	const compare = (a: (typeof ranked)[number], b: (typeof ranked)[number]) => {
		const left = cards.get(a) ?? priorityCard(a);
		return compareDecisionFreshness(
			left,
			cards.get(b) ?? priorityCard(b),
			now,
			timeZone,
			(card) => (card === left ? a.priority : b.priority),
		);
	};

	return { rows: ranked, rank, compare };
}
