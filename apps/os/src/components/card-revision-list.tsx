import { DecisionContextSection } from "@/components/decision-context-section";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { CardRevisionComparison } from "@/components/card-revision-diff";
import type { CardRevisionsState } from "@/components/use-card-revisions";

export function CardRevisionList({
	state,
	disabled,
}: {
	state: CardRevisionsState;
	disabled: boolean;
}) {
	const {
		revisions,
		historyOpen,
		setHistoryOpen,
		current,
		revising,
		restore,
		history,
	} = state;
	return (
		<>
			{revisions.length > 0 && (
				<DecisionContextSection
					title="Versions"
					sectionId="why"
					trigger
					defaultOpen
				>
					<Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
						<CollapsibleDefaultTrigger className="group/disclosure w-full">
							Version history
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<CardRevisionComparison state={state} />

							<div className="grid gap-4 pt-3">
								{[...revisions].reverse().map((revision) => (
									<article key={revision.id} className="grid gap-2">
										<p>
											Version {revision.revision} ·{" "}
											{revision.cause === "agent_rewrite"
												? "Agent rewrite"
												: revision.cause === "human_edit"
													? "Your edit"
													: revision.cause === "restore"
														? "Restored"
														: "Original"}
										</p>
										{revision.instruction && (
											<p className="text-kumo-subtle">
												Requested: {revision.instruction}
											</p>
										)}
										<p className="whitespace-pre-wrap break-words">
											{revision.body}
										</p>
										{revision.proposal && (
											<ul className="grid gap-2">
												{[
													revision.proposal.item,
													...revision.proposal.children,
												].map((item) => (
													<li key={item.sourceIntentId}>
														<strong>{item.title}</strong>
														{item.description && (
															<p className="whitespace-pre-wrap">
																{item.description}
															</p>
														)}
													</li>
												))}
											</ul>
										)}
										{revision.revision !== current?.revision && (
											<Button
												variant="outline"
												className="w-fit"
												disabled={disabled || restore.isPending || revising}
												onClick={() => restore.mutate(revision.revision)}
											>
												Restore version {revision.revision}
											</Button>
										)}
									</article>
								))}
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
					{history.hasNextPage && (
						<Button
							variant="ghost"
							disabled={history.isFetchingNextPage}
							onClick={() => void history.fetchNextPage()}
						>
							Load older versions
						</Button>
					)}
				</DecisionContextSection>
			)}
		</>
	);
}
