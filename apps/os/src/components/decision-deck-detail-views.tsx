import type { ContextType } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { PROPOSAL_DIGEST_SCHEMA } from "@tedix/api-contract/utils/proposal-digest";
import { laneRequestHarness } from "@tedix/api-contract/utils/lane-runner-asker";
import { DecisionOutputSources } from "./cited-output";
import { DecisionContextSection } from "@/components/decision-context-section";
import type { ProposerContext } from "@/components/feed-deck-primitives";
import { DecisionEnvelopeCard } from "@/components/decision-envelope-card";
import { WorkInteractionDecisionCard } from "@/components/work-interaction-decision-card";
import { ApprovalDecisionCard } from "@/components/work-decision-stack";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { WorkApprovalDecisionCard } from "@/components/work-approval-decision-card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { envelopeAnswer } from "@/lib/decision-deck";
import { resolvingResponseOf } from "@/lib/decision-outcome";
import { DecisionCardOutcome } from "@/components/decision-card-outcome";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { workRefreshOptions } from "@/lib/work-refresh";
import { WorkReadNotice } from "@/components/work-read-region";
import { respondConfirmed } from "@/lib/respond-confirmed";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { workActorReference } from "@/lib/work-actor";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionDeck } from "./use-decision-deck";

type SelectedDecision = NonNullable<DecisionDeck["selected"]>;

const deadlineLabel = (deadline: string) =>
	/^\d{4}-\d{2}-\d{2}$/.test(deadline)
		? absoluteDate(deadline)
		: absoluteTime(deadline);

function codingToolMark(metadata: unknown) {
	const runner = laneRequestHarness(metadata);
	return runner === "tedi" ? undefined : runner;
}

export function decisionDeckProposer(
	deck: Pick<DecisionDeck, "projectLabel" | "projectNames">,
	{ row, project }: SelectedDecision,
): ContextType<typeof ProposerContext> {
	const request = row?.request;
	// A digest covers several tasks; the one it is filed under says nothing about it.
	const work =
		request?.metadata.schema === PROPOSAL_DIGEST_SCHEMA
			? undefined
			: {
					title: row?.workItem?.title,
					id: row?.workItem?.id ?? request?.workItemId,
				};
	return {
		source: request
			? {
					channel: "Decision capture",
					capturedAt: request.requestedAt,
					evidenceUrl: `/work/interactions/${request.id}`,
				}
			: undefined,
		project: project ? deck.projectLabel(project) : undefined,
		projectId: deck.projectNames.has(project) ? project : undefined,
		requestingHarness: codingToolMark(request?.metadata),
		workItemTitle: work?.title,
		workItemId: work?.id ?? undefined,
		actor: request
			? workActorReference(
					request.creatorType,
					request.creatorId,
					{
						...request.metadata,
						agentHarness: row?.creatorHarness ?? request.metadata.agentHarness,
					},
					request.creatorSessionId,
				)
			: undefined,
	};
}

export function DecisionDeckNotices({
	deck: { usesEnvelope, expired, expiresAt, pastDeadline },
	deadline,
}: {
	deck: Pick<
		DecisionDeck,
		"usesEnvelope" | "expired" | "expiresAt" | "pastDeadline"
	>;
	deadline: SelectedDecision["deadline"];
}) {
	return (
		<>
			{!usesEnvelope && expired && (
				<Text>{OS_COPY.decisionDeck.expires(0)}</Text>
			)}
			{(deadline || expiresAt) && (
				<DecisionContextSection title={decisionText("Dates")}>
					<dl className="fd-card-dates">
						{deadline && (
							<>
								<dt>{decisionText("Due")}</dt>
								<dd>{deadlineLabel(deadline)}</dd>
							</>
						)}
						{expiresAt && (
							<>
								<dt>{decisionText("Expires")}</dt>
								<dd>{absoluteTime(expiresAt)}</dd>
							</>
						)}
					</dl>
				</DecisionContextSection>
			)}
			{usesEnvelope && pastDeadline && (
				<p role="status">{OS_COPY.decisionDeck.revalidate}</p>
			)}
		</>
	);
}

function DecisionHistoryOutcome({
	row,
}: {
	row: NonNullable<SelectedDecision["row"]>;
}) {
	const detail = useQuery({
		...workInteractionDetailQueryOptions(row.request.id),
		...workRefreshOptions,
		enabled: row.effectiveState === "resolved",
	});
	return (
		<>
			<DecisionCardOutcome
				request={detail.data?.request ?? row.request}
				state={detail.data?.effectiveState ?? row.effectiveState}
				response={resolvingResponseOf(detail.data)}
			/>
			{detail.isError && (
				<WorkReadNotice
					failed
					partial
					errors={[detail.error]}
					retrying={detail.isFetching}
					retry={detail.refetch}
				/>
			)}
		</>
	);
}

export function DecisionDeckSelectedCard({
	deck,
	selected,
	config,
}: {
	deck: DecisionDeck;
	selected: SelectedDecision;
	config: DecisionDeckConfig;
}) {
	const { mode, current, decisions, practiceMode, expired, next, previous } =
		deck;
	const { id, row } = selected;
	const request = row?.request;
	const revisionTarget = request
		? { requestId: request.id, version: request.version }
		: undefined;
	const askedBy = row?.askedBy ?? decisionText("Your tedi");

	if (mode === "history") {
		return (
			<WorkDecisionCard
				revisionTarget={revisionTarget}
				kind={current?.kind ?? "decision"}
				title={selected.label}
				askedBy={askedBy}
				body={request?.prompt}
				citedSources={
					<DecisionOutputSources
						sources={current?.sources}
						requestSources={request?.metadata.decisionSources}
					/>
				}
				faceContent={row && <DecisionHistoryOutcome row={row} />}
				why={
					<Link href={`/work/interactions/${id}`}>
						{decisionText("Read the saved answer and history")}
					</Link>
				}
				disabled
				onDecision={async () => {}}
				onNext={next}
				onPrevious={previous}
			/>
		);
	}

	if (id.startsWith("work-approval:")) {
		return (
			<WorkApprovalDecisionCard
				row={decisions.work.find(
					(row) => `work-approval:${row.proposal.id}` === id,
				)!}
				onNext={next}
				onPrevious={previous}
			/>
		);
	}

	if (id.startsWith("approval:")) {
		return (
			<ApprovalDecisionCard
				id={id.slice("approval:".length)}
				onNext={next}
				onPrevious={previous}
			/>
		);
	}

	if (
		current &&
		(practiceMode ||
			current.kind === "approval" ||
			current.kind === "adr" ||
			current.kind === "decision" ||
			current.options.some((option) => option.effect))
	) {
		return (
			<DecisionEnvelopeCard
				cardId={practiceMode ? undefined : id}
				question={request?.prompt}
				revisionTarget={revisionTarget}
				decision={current}
				requestSources={request?.metadata?.decisionSources}
				defaultLowStakesToDelegate={config.defaultLowStakesToDelegate}
				askedBy={practiceMode ? decisionText("Example") : askedBy}
				disabled={!practiceMode && expired}
				onNext={next}
				onPrevious={previous}
				onDecision={async (feedback, choice, elapsedMs) => {
					if (practiceMode) {
						deck.setPractice((value) => [
							...value,
							{
								id: crypto.randomUUID(),
								classId: current.classId,
								choice,
								signal: feedback.signal,
								at: new Date().toISOString(),
								elapsedMs,
							},
						]);
						return;
					}
					const result = await respondConfirmed(
						osApi.workInteractions,
						envelopeAnswer(row!.request, current, feedback, choice, elapsedMs),
					);
					// Outside the decide queue nothing removes the card
					// optimistically, so read the queue again.
					if (mode !== "decide")
						void deck.client.invalidateQueries({
							queryKey: osQuery.workInteractions.key(),
						});
					return result;
				}}
			/>
		);
	}

	return (
		<WorkInteractionDecisionCard
			requestId={id}
			preview={row}
			askedBy={row?.askedBy}
			autoFocus
			onNext={next}
			onPrevious={previous}
		/>
	);
}
