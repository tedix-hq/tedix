import { useDeferredValue, useEffect, useRef, useState } from "react";
import { ArrowDown } from "@phosphor-icons/react";
import type { WorkActorReference } from "@tedix/api-contract/schemas/os-work-actor";
import { DecisionAgentDetails } from "@/components/decision-agent-details";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { DecisionFooter } from "@/components/decision-footer";
import { isAnswer } from "@/components/decision-footer-actions";
import { DecisionProposalHeading } from "@/components/decision-proposal-body";
import { DecisionRequestBody } from "@/components/decision-request-body";
import {
	DecisionSourceLinks,
	FeedDeckCard,
	ProposerChip,
} from "@/components/feed-deck-primitives";
import {
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import type { useDecisionExposure } from "@/components/use-decision-exposure";
import type { useDecisionGestures } from "@/components/use-decision-gestures";
import type { useDecisionMotion } from "@/components/use-decision-motion";
import { Link } from "@/components/kumo/link";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { WorkLayoutRegion } from "@/components/work-layout";
import { absoluteTime, relativeTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";
import { decisionText } from "@/shared/os-copy-decisions";

export function DecisionCardLayout({
	heading,
	pageTitle,
	task,
	askerActor,
	askedAt,
	motion,
	gestures,
	onClickCapture,
	card,
}: {
	heading: string;
	pageTitle?: string;
	/** The task's title, when the question alone does not say what it is about. */
	task?: { id?: string; title: string };
	askerActor?: WorkActorReference;
	askedAt?: string;
	motion: ReturnType<typeof useDecisionMotion>;
	gestures: ReturnType<typeof useDecisionGestures>;
	onClickCapture: ReturnType<typeof useDecisionExposure>["onClickCapture"];
	card: Omit<
		DecisionCardView,
		| "footer"
		| "painted"
		| "detailsOpen"
		| "setDetailsOpen"
		| "whyTarget"
		| "setWhyTarget"
	>;
}) {
	const { section, asker } = card;
	const footer = useRef<HTMLDivElement>(null);
	const continueReply = useRef<HTMLDivElement>(null);
	const hasReply =
		!card.disabled &&
		!card.saved &&
		!card.secureConnection &&
		card.actions.some(isAnswer);
	useEffect(() => {
		const node = section.current;
		if (!node?.closest(".fd-deck-current")) return;
		const page = node.closest('[data-slot="page"]') ?? document.documentElement;
		const observer = new ResizeObserver(() => {
			node.toggleAttribute(
				"data-sticky-actions",
				node.offsetHeight >
					Math.min(page.clientHeight, document.documentElement.clientHeight),
			);
		});
		observer.observe(page);
		observer.observe(node);
		return () => observer.disconnect();
	}, [section]);
	useEffect(() => {
		const cue = continueReply.current;
		const target = footer.current;
		const page = cue?.closest<HTMLElement>('[data-slot="page"]');
		if (!cue || !target || !page || !cue.closest(".fd-deck-current")) return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (!entry?.rootBounds) return;
				const moreToRead =
					entry.boundingClientRect.bottom > entry.rootBounds.bottom;
				if (!moreToRead && cue.contains(document.activeElement)) {
					target.focus({ preventScroll: true });
				}
				cue.toggleAttribute("data-more-to-read", moreToRead);
			},
			{ root: page, threshold: [0, 1] },
		);
		observer.observe(target);
		return () => observer.disconnect();
	}, [hasReply]);

	function continueReading() {
		const bar = continueReply.current?.firstElementChild;
		const target = footer.current;
		const page = bar?.closest<HTMLElement>('[data-slot="page"]');
		if (!bar || !target || !page) return;
		const { top, bottom } = page.getBoundingClientRect();
		const distance = Math.ceil(target.getBoundingClientRect().bottom - bottom);
		// Keep the last readable line as an overlap between screens.
		const step = bar.getBoundingClientRect().top - top - 24;
		page.scrollBy({ top: Math.max(0, Math.min(distance, Math.max(44, step))) });
	}
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [whyTarget, setWhyTarget] = useState<HTMLDivElement | null>(null);
	// Closed panels and the More actions menu join on the render after the card appears.
	const painted = useDeferredValue(true, false);
	const view: DecisionCardView = {
		...card,
		footer,
		detailsOpen,
		setDetailsOpen,
		whyTarget,
		setWhyTarget,
		painted,
	};
	return (
		<section
			ref={section}
			aria-label={heading}
			tabIndex={0}
			className="fd-decision min-w-0 rounded-xl"
			style={motion.style}
			data-dragging={motion.dragging}
			data-direction={motion.direction}
			data-exiting={motion.exiting}
			onClickCapture={onClickCapture}
			{...gestures}
		>
			<FeedDeckCard>
				<WorkLayoutRegion
					region="card"
					slots={{
						heading: (
							<CardHeader>
								<CardDescription className="flex flex-wrap items-center gap-2">
									<div className="fd-card-meta flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
										<ProposerChip name={asker} actor={askerActor} />
										{askedAt ? (
											<time
												className="whitespace-nowrap"
												dateTime={askedAt}
												title={absoluteTime(askedAt)}
											>
												{relativeTime(askedAt)}
											</time>
										) : null}
									</div>
								</CardDescription>
								{task && (
									<Text role="label" tone="secondary" data-decision-task>
										{task.id ? (
											<Link
												href={`/work/items/${task.id}`}
												variant="record"
												className="max-w-full"
											>
												{task.title}
											</Link>
										) : (
											task.title
										)}
									</Text>
								)}
								{heading !== pageTitle && (
									<CardTitle className="text-xl leading-snug">
										<DecisionProposalHeading title={heading} />
									</CardTitle>
								)}
							</CardHeader>
						),
						request: (
							<CardContent>
								<DecisionRequestBody view={view} />
								<DecisionSourceLinks
									heading={heading}
									taskLinked={Boolean(task?.id)}
								/>
							</CardContent>
						),
						actions: (
							<>
								{hasReply && (
									<div ref={continueReply} className="fd-continue-reply">
										<div className="fd-continue-reply-bar">
											<Button variant="outline" onClick={continueReading}>
												{decisionText(
													germanCopy("Continue to reply", "Weiter zur Antwort"),
												)}
												<ArrowDown aria-hidden />
											</Button>
										</div>
									</div>
								)}
								<DecisionFooter view={view} />
							</>
						),
					}}
				/>
				{/* Technical context: one disclosure, always last on the card. */}
				<CardContent className="fd-card-details empty:hidden">
					<DecisionAgentDetails view={view} />
				</CardContent>
			</FeedDeckCard>
		</section>
	);
}
