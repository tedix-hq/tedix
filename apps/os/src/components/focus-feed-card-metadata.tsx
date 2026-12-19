import { useContext, type ReactNode } from "react";
import {
	CheckCircle,
	CircleHalf,
	StopCircle,
	XCircle,
} from "@phosphor-icons/react";
import type { WorkActorReference } from "@tedix/api-contract/schemas/os-work-actor";
import { feedDisplayCard } from "@tedix/api-contract/utils/attention-feed-card";
import { decisionCardFallbackTitle } from "@tedix/api-contract/utils/decision-card-copy";
import type { FocusItem } from "@tedix/api-contract/utils/focus-feed";
import {
	activityHeadline,
	activityStatus,
	type ActivityStatusTone,
} from "@/lib/feed-timeline";
import { plainWhyMe } from "@/lib/plain-decision-text";
import { absoluteTime, relativeTime } from "@/lib/time";
import { resolveWorkContributor } from "@/lib/work-actor";
import { OS_COPY } from "@/shared/os-copy";
import { DecisionContextSection } from "./decision-context-section";
import { FeedOutcomePreview } from "./feed-outcome-preview";
import { Badge } from "./kumo/badge";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";
import {
	WorkActorAvatar,
	WorkActorDirectoryContext,
} from "./work-actor-avatar";
import { WorkSourceProvenance } from "./work-source-provenance";

const STATUS_CHIP = {
	success: { variant: "success", Icon: CheckCircle },
	warning: { variant: "warning", Icon: CircleHalf },
	neutral: { variant: "secondary", Icon: StopCircle },
	error: { variant: "error", Icon: XCircle },
} as const;

function ActivityStatusBadge({
	tone,
	label,
}: {
	tone: ActivityStatusTone;
	label: string;
}) {
	const { variant, Icon } = STATUS_CHIP[tone];
	return (
		<Badge variant={variant} className="gap-1">
			<Icon aria-hidden className="size-3" weight="bold" />
			{label}
		</Badge>
	);
}

const RECEIPT_NOTES = [
	OS_COPY.feed.workExplanation,
	OS_COPY.feed.resultExplanation,
	OS_COPY.feed.correctionExplanation,
];

type FeedCardSourceProps = {
	item: FocusItem;
	actor: string;
	identity?: WorkActorReference;
};

export function feedCardStory(item: FocusItem, identity?: WorkActorReference) {
	// A pending choice is a pointer to its Decisions card; the card owns the story.
	const deckCard = ["decision", "approval"].includes(item.kind)
		? item.id.replace(/^decision:/, "")
		: undefined;
	const decisionHref = deckCard
		? `/work?tab=needs-you&type=decisions#card=${encodeURIComponent(deckCard)}`
		: item.source;
	const story = item.needsAction
		? {
				headline:
					item.presentation?.title ??
					decisionCardFallbackTitle(item.sentence, 160),
				detail: "",
			}
		: activityHeadline(item, RECEIPT_NOTES);
	const headline =
		!item.needsAction &&
		identity?.type !== "user" &&
		item.presentation?.version === 2
			? item.presentation.title
			: story.headline;
	return { headline, detail: story.detail, decisionHref };
}

export function FeedCardByline({
	item,
	actor,
	identity,
	project,
}: FeedCardSourceProps & { project?: string }) {
	const directory = useContext(WorkActorDirectoryContext);
	const resolved = resolveWorkContributor(identity, actor, directory);
	return (
		<div className="ft-byline ft-post-author flex-wrap">
			<WorkActorAvatar
				actor={identity}
				name={actor}
				className="ft-avatar"
				detail={`${actor}${project ? ` · ${project}` : ""}`}
			/>
			<Text as="span" className="min-w-0 break-words font-semibold">
				{resolved.label}
			</Text>
			{project && (
				<Text as="span" tone="secondary">
					·{" "}
					{item.projectId ? (
						<Link href={`/work/projects/${item.projectId}`} variant="record">
							{project}
						</Link>
					) : (
						project
					)}
				</Text>
			)}
			<time dateTime={item.at} title={absoluteTime(item.at)}>
				· {relativeTime(item.at)}
			</time>
		</div>
	);
}

function FeedCardProvenance({
	item,
	actor,
	identity,
	details,
}: FeedCardSourceProps & { details?: boolean }) {
	return (
		<WorkSourceProvenance
			actor={identity}
			name={actor}
			source={{
				channel: "Work activity",
				capturedAt: item.at,
				evidenceUrl: item.source,
			}}
			details={details}
		/>
	);
}

export function FeedCardDetails({
	item,
	actor,
	identity,
	detail,
	decisionHref,
	more,
	children,
}: FeedCardSourceProps & {
	detail: string;
	decisionHref: string;
	more: ReactNode;
	children: ReactNode;
}) {
	const status = activityStatus(item);
	const options = feedDisplayCard(item).options;
	const quote =
		item.kind === "correction" ||
		item.kind === "signal" ||
		identity?.type === "user";
	return (
		<>
			{item.presentation?.version === 2 && item.presentation.story && (
				<div className="grid gap-1">
					<Text>{item.presentation.story}</Text>
					{plainWhyMe(item.presentation.whyMe) && (
						<Text>
							<strong>Why you:</strong> {plainWhyMe(item.presentation.whyMe)}
						</Text>
					)}
					<Text>
						<strong>Recommended:</strong> {item.presentation.recommendation}
					</Text>
				</div>
			)}
			{options.length > 0 && (
				<ul aria-label="Options" className="grid gap-1">
					{options.map((option) => (
						<li key={option.id}>
							<strong>
								{option.label}
								{option.recommended && " · Recommended"}
							</strong>
							: {option.consequence}
						</li>
					))}
				</ul>
			)}
			<div className="ft-detail-row">
				{item.needsAction && (
					<Link href={decisionHref} variant="plain" className="ft-chip-link">
						<Badge variant="warning">
							{OS_COPY.feed.timeline.status.needsYou}
						</Badge>
					</Link>
				)}
				{status && <ActivityStatusBadge {...status} />}
				{detail && (
					<p
						className={quote ? "ft-detail ft-quote" : "ft-detail"}
						title={detail}
					>
						{detail}
					</p>
				)}
				{!item.needsAction && more}
			</div>
			{!item.needsAction &&
				(item.attachment || (item.workItemId && item.kind === "result")) && (
					<div className="ft-preview">
						<FeedOutcomePreview item={item} compact />
					</div>
				)}
			{/* Work done on someone's behalf names them up front; other sources sit behind More. */}
			{identity?.contributor && (
				<FeedCardProvenance item={item} actor={actor} identity={identity} />
			)}
			{children}
		</>
	);
}

export function FeedCardReceipt({
	item,
	actor,
	identity,
	id,
	open,
}: FeedCardSourceProps & { id: string; open: boolean }) {
	return (
		<div id={id} role="region" aria-label={OS_COPY.feed.details} hidden={!open}>
			{open && (
				<div className="focus-receipt">
					<FeedCardProvenance
						item={item}
						actor={actor}
						identity={identity}
						details
					/>
					{!item.attachment && <FeedOutcomePreview item={item} />}
					<Text tone="secondary" className="whitespace-pre-line">
						{item.explanation}
					</Text>
					<Link variant="record" href={item.source}>
						{OS_COPY.feed.source}
					</Link>
				</div>
			)}
		</div>
	);
}

export function FeedCardContext({
	item,
	actor,
	identity,
	section,
}: FeedCardSourceProps & { section: string }) {
	return (
		<DecisionContextSection sectionId={section} title="Why this update">
			<FeedCardProvenance
				item={item}
				actor={actor}
				identity={identity}
				details
			/>
			<Text>{item.explanation}</Text>
			{item.because && <Text>{item.because}</Text>}
			<Text tone="secondary">
				Ranked using urgency, importance, value, continuity, freshness and the
				time it takes to read.
			</Text>
		</DecisionContextSection>
	);
}
