import type { ReactNode } from "react";
import { DecisionOutputSources } from "./cited-output";
import { decisionOutcome } from "@/lib/decision-outcome";
import { respondConfirmed } from "@/lib/respond-confirmed";
import { CardSnooze } from "@/components/card-snooze";
import { DeckStewardHandoff } from "@/components/deck-steward-handoff";
import { DeckNotUseful } from "@/components/deck-not-useful";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import { DecisionContextSection } from "@/components/decision-context-section";
import { workActorReference } from "@/lib/work-actor";
import {
	DeckCurationContext,
	DeckDraftContext,
	DeckFooterContext,
	DeckNoticeContext,
	type DeckCardDraft,
} from "@/components/deck-presentation-context";
import {
	ProposerContext,
	ShortcutTooltip,
} from "@/components/feed-deck-primitives";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { DecisionEnvelopeCard } from "@/components/decision-envelope-card";
import { WorkInteractionDecisionCard } from "@/components/work-interaction-decision-card";
import { ApprovalDecisionCard } from "@/components/work-decision-stack";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { envelopeAnswer } from "@/lib/decision-deck";
import { WorkApprovalDecisionCard } from "@/components/work-approval-decision-card";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import { absoluteTime } from "@/lib/time";
import { codingToolMark, deadlineLabel } from "./decision-deck-labels";
import type { DecisionDeck } from "./use-decision-deck";

export function DecisionDeckDetail({
	deck,
	config,
	drafts,
	selectedCardKey,
	pageButton,
	phonePaging,
}: {
	deck: DecisionDeck;
	config: DecisionDeckConfig;
	drafts: { current: Map<string, DeckCardDraft> };
	selectedCardKey: string | null;
	pageButton: (direction: "previous" | "next") => ReactNode;
	phonePaging: ReactNode;
}) {
	const {
		mode,
		selected,
		usesEnvelope,
		expired,
		expiresAt,
		pastDeadline,
		practiceMode,
		saving,
		clearFocusCard,
		setIndex,
		setPractice,
		client,
		current,
		later,
		projectLabel,
		projectNames,
		optimisticDecision,
		filtered,
		decisions,
		next,
		previous,
	} = deck;
	if (!selected) return null;
	const laneFailureDecision =
		selected.row?.request.creatorType === "system" &&
		selected.row.request.metadata.source === "lane-failure-limit";
	return (
		<div className="fd-deck-current">
			<DeckNoticeContext.Provider
				value={
					<>
						{!usesEnvelope && expired && (
							<Text>{OS_COPY.decisionDeck.expires(0)}</Text>
						)}
						{(selected.deadline || expiresAt) && (
							<DecisionContextSection title={decisionText("Dates")}>
								<dl className="fd-card-dates">
									{selected.deadline && (
										<>
											<dt>{decisionText("Due")}</dt>
											<dd>{deadlineLabel(selected.deadline)}</dd>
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
				}
			>
				<DeckCurationContext.Provider
					value={
						mode === "decide" &&
						!practiceMode &&
						!laneFailureDecision &&
						selected.row?.request ? (
							<DeckNotUseful
								key={`${selected.row.request.id}:${selected.row.request.version}`}
								request={selected.row.request}
								disabled={saving}
							/>
						) : null
					}
				>
					<DeckFooterContext.Provider
						value={
							<>
								{mode === "decide" &&
									!laneFailureDecision &&
									selected?.row?.request.kind === "question" &&
									selected.row.request.metadata.approvalOperation ===
										undefined && (
										<DeckStewardHandoff
											key={`${selected.row.request.id}:${selected.row.request.version}`}
											request={selected.row.request}
											reason={selected.priority.reason}
											onRouted={async () => {
												clearFocusCard();
												setIndex(0);
												await client.invalidateQueries({
													queryKey: osQuery.workInteractions.key(),
												});
											}}
										/>
									)}
								{mode === "decide" && !laneFailureDecision && selected?.row && (
									<CardSnooze
										key={`snooze:${selected.row.request.id}:${selected.row.request.version}`}
										request={selected.row.request}
										onSnoozed={async () => {
											clearFocusCard();
											setIndex(0);
											await client.invalidateQueries({
												queryKey: osQuery.workInteractions.key(),
											});
										}}
									/>
								)}
								{mode !== "history" &&
									!current?.options.some(
										(option) => option.intent === "later",
									) && (
										<ShortcutTooltip
											label={decisionText(
												"Not now · back next time you open Decisions",
											)}
											shortcut="L"
										>
											<Button
												variant="outline"
												data-deck-later
												onClick={() => later?.()}
											>
												{decisionText("Not now")}
											</Button>
										</ShortcutTooltip>
									)}
							</>
						}
					>
						{" "}
						<ProposerContext.Provider
							value={{
								source: selected.row
									? {
											channel: "Decision capture",
											capturedAt: selected.row.request.requestedAt,
											evidenceUrl: `/work/interactions/${selected.row.request.id}`,
										}
									: undefined,
								project: selected.project
									? projectLabel(selected.project)
									: undefined,
								projectId: projectNames.has(selected.project)
									? selected.project
									: undefined,
								requestingHarness: codingToolMark(
									selected.row?.request.metadata,
								),
								workItemTitle: selected.row?.workItem?.title,
								workItemId:
									selected.row?.workItem?.id ??
									selected.row?.request.workItemId ??
									undefined,
								actor: selected.row
									? workActorReference(
											selected.row.request.creatorType,
											selected.row.request.creatorId,
											{
												...selected.row.request.metadata,
												agentHarness:
													selected.row.creatorHarness ??
													selected.row.request.metadata.agentHarness,
											},
											selected.row.request.creatorSessionId,
										)
									: undefined,
							}}
						>
							<OptimisticDeckDecisionContext.Provider
								value={optimisticDecision}
							>
								<DeckDraftContext.Provider
									value={
										mode !== "history" && selectedCardKey
											? {
													key: selectedCardKey,
													read: (key) => drafts.current.get(key),
													write: (key, value) => {
														if (value) drafts.current.set(key, value);
														else drafts.current.delete(key);
													},
													clear: (key) => {
														drafts.current.delete(key);
													},
												}
											: null
									}
								>
									<div
										key={selectedCardKey ?? selected.id}
										className="fd-decision-stack"
										data-has-next={filtered.length > 1}
										data-instant={mode === "decide"}
									>
										{mode === "history" ? (
											<WorkDecisionCard
												revisionTarget={
													selected.row
														? {
																requestId: selected.row.request.id,
																version: selected.row.request.version,
															}
														: undefined
												}
												kind={current?.kind ?? "decision"}
												title={selected.label}
												askedBy={
													selected.row?.askedBy ?? decisionText("Your tedi")
												}
												body={selected.row?.request.prompt}
												citedSources={
													<DecisionOutputSources
														sources={current?.sources}
														requestSources={
															selected.row?.request.metadata.decisionSources
														}
													/>
												}
												why={
													<>
														{selected.row && (
															<p data-decision-outcome>
																{
																	decisionOutcome(
																		selected.row.request,
																		selected.row.effectiveState,
																	)?.line
																}
															</p>
														)}
														<Link href={`/work/interactions/${selected.id}`}>
															{decisionText(
																"Read the saved answer and history",
															)}
														</Link>
													</>
												}
												disabled
												onDecision={async () => {}}
												onNext={next}
												onPrevious={previous}
											/>
										) : selected.id.startsWith("work-approval:") ? (
											<WorkApprovalDecisionCard
												row={decisions.work.find(
													(row) =>
														`work-approval:${row.proposal.id}` === selected.id,
												)!}
												onNext={next}
												onPrevious={previous}
											/>
										) : selected.id.startsWith("approval:") ? (
											<ApprovalDecisionCard
												id={selected.id.slice("approval:".length)}
												onNext={next}
												onPrevious={previous}
											/>
										) : current &&
										  (practiceMode ||
												current.kind === "approval" ||
												current.kind === "adr" ||
												current.kind === "decision" ||
												current.options.some((option) => option.effect)) ? (
											<DecisionEnvelopeCard
												cardId={practiceMode ? undefined : selected.id}
												revisionTarget={
													selected.row
														? {
																requestId: selected.row.request.id,
																version: selected.row.request.version,
															}
														: undefined
												}
												decision={current}
												requestSources={
													selected.row?.request.metadata?.decisionSources
												}
												defaultLowStakesToDelegate={
													config.defaultLowStakesToDelegate
												}
												askedBy={
													practiceMode
														? decisionText("Example")
														: (selected.row?.askedBy ??
															decisionText("Your tedi"))
												}
												disabled={
													mode === "history" || (!practiceMode && expired)
												}
												onNext={next}
												onPrevious={previous}
												onDecision={async (feedback, choice, elapsedMs) => {
													if (practiceMode) {
														setPractice((value) => [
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
													const request = selected.row!.request;
													const result = await respondConfirmed(
														osApi.workInteractions,
														envelopeAnswer(
															request,
															current,
															feedback,
															choice,
															elapsedMs,
														),
													);
													// Outside the decide queue nothing removes the card
													// optimistically, so read the queue again.
													if (mode !== "decide")
														void client.invalidateQueries({
															queryKey: osQuery.workInteractions.key(),
														});
													return result;
												}}
											/>
										) : (
											<WorkInteractionDecisionCard
												requestId={selected.id}
												preview={selected.row}
												askedBy={selected.row?.askedBy}
												autoFocus
												onNext={next}
												onPrevious={previous}
											/>
										)}
									</div>
								</DeckDraftContext.Provider>
							</OptimisticDeckDecisionContext.Provider>
						</ProposerContext.Provider>
					</DeckFooterContext.Provider>
				</DeckCurationContext.Provider>
			</DeckNoticeContext.Provider>
			{phonePaging}
			{mode === "history" ? (
				<div className="fd-deck-navigation">
					{pageButton("previous")}
					{pageButton("next")}
				</div>
			) : null}
		</div>
	);
}
