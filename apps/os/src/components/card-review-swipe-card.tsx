import { FeedDeckDisclosure } from "@/components/feed-deck-primitives";
import { ArrowSquareOut, CheckCircle } from "@phosphor-icons/react";
import { type ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { isActionLabel, plainWhy } from "@tedix/api-contract/utils/card-review";
import {
	type ReviewCard,
	sourceParts,
} from "@tedix/api-contract/utils/card-review-sheet";
import { resultParts } from "@tedix/api-contract/utils/card-review-run";
import { decisionText } from "@/shared/os-copy-decisions";
import { cn } from "@/lib/utils";
import { useCardReviewSwipe } from "./use-card-review-gestures";

export function SwipeCard({
	card,
	ruleText,
	rankedFor,
	onSwipe,
	disabled,
}: {
	card: ReviewCard;
	ruleText: Map<string, string> | undefined;
	/** The factory's top score inputs, e.g. "fresh thread, buyer intent". */
	rankedFor: string | null;
	onSwipe: (direction: "left" | "right") => void;
	disabled: boolean;
}) {
	const {
		dx,
		intent,
		strength,
		onPointerDown,
		onPointerMove,
		finish,
		onPointerCancel,
	} = useCardReviewSwipe(disabled, onSwipe);

	const rules = card.ruleIds
		.map((id) => ({ id, text: ruleText?.get(id) }))
		.filter((rule): rule is { id: string; text: string } => !!rule.text);

	return (
		<article
			data-card-review-card
			aria-label={`Card ${card.number}${card.type ? `: ${card.type}` : ""}`}
			className={cn(
				"card-review-card relative flex touch-pan-y select-none flex-col gap-3 rounded-2xl border border-kumo-line bg-kumo-elevated p-4 shadow-tedix-raised sm:p-5",
				dx === 0 && "transition-transform duration-200 ease-out",
			)}
			style={{
				transform: dx ? `translateX(${dx}px) rotate(${dx / 30}deg)` : undefined,
			}}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={finish}
			onPointerCancel={onPointerCancel}
		>
			{intent && (
				<div
					aria-hidden
					className={cn(
						"pointer-events-none absolute top-4 rounded-md border-2 px-2 py-0.5 font-semibold uppercase tracking-wide",
						intent === "useful"
							? "left-4 border-kumo-success text-kumo-success"
							: "right-4 border-kumo-danger text-kumo-danger",
					)}
					style={{ opacity: strength }}
				>
					{intent === "useful"
						? decisionText("Useful")
						: decisionText("Not useful")}
				</div>
			)}
			<div className="flex flex-wrap items-center gap-1.5">
				<Badge variant="secondary">{card.channel}</Badge>
				{card.type && <Badge variant="outline">{card.type}</Badge>}
				<FaceChips card={card} />
				<Text as="span" role="caption" tone="secondary" className="ml-auto">
					{card.sheetTitle} · #{card.number}
				</Text>
			</div>

			{card.who && (
				<Text as="p" role="body" tone="strong" className="m-0">
					{card.who}
				</Text>
			)}
			<SourceLine text={card.sourceText} />

			<Text as="p" role="body" className="m-0 whitespace-pre-wrap">
				{plainWhy(card.why)}
			</Text>
			<RankedFor text={rankedFor} />

			{card.action && !isActionLabel(card.action) && (
				<section
					aria-label={decisionText("Suggested action")}
					className="flex flex-col gap-1"
				>
					<Text as="h3" role="caption" tone="secondary" className="m-0">
						{decisionText("Suggested action")}
					</Text>
					<Text as="p" role="body" className="m-0">
						{card.action}
					</Text>
				</section>
			)}
			{card.result && (
				<Text
					as="p"
					role="label"
					tone={resultParts(card.result).failed ? "error" : "secondary"}
					className="m-0"
					data-card-review-result
				>
					Last try: {card.result}
				</Text>
			)}
			{card.draft && (
				<section
					aria-label={decisionText("Draft")}
					className="flex flex-col gap-1"
				>
					<Text as="h3" role="caption" tone="secondary" className="m-0">
						{decisionText("Draft")}
					</Text>
					<blockquote className="m-0 select-text whitespace-pre-wrap rounded-lg border-l-2 border-kumo-line bg-kumo-tint px-3 py-2 type-tedix-body">
						{card.draft}
					</blockquote>
				</section>
			)}
			{rules.length > 0 && (
				<Details summary={decisionText("Details")}>
					{rules.map((rule, index) => (
						<Text
							key={rule.id}
							as="p"
							role="caption"
							tone="secondary"
							className="m-0"
						>
							<span className="font-medium" title={rule.id}>
								{index + 1}.
							</span>{" "}
							{rule.text}
						</Text>
					))}
				</Details>
			)}
		</article>
	);
}

/** The factory's effort and timing chips; nothing when the sheet has neither. */
export function FaceChips({
	card,
}: {
	card: Pick<ReviewCard, "effort" | "timing">;
}) {
	if (!card.effort && !card.timing) return null;
	return (
		<span className="flex flex-wrap gap-1.5" data-card-review-chips>
			{card.effort && <Badge variant="outline">{card.effort}</Badge>}
			{card.timing && <Badge variant="outline">{card.timing}</Badge>}
		</span>
	);
}

/** One line naming the factory's top score inputs for this card. */
export function RankedFor({ text }: { text: string | null }) {
	if (!text) return null;
	return (
		<Text
			as="p"
			role="caption"
			tone="secondary"
			className="m-0"
			data-card-review-ranked-for
		>
			{decisionText("Why this card")}: {text}
		</Text>
	);
}

function hostOf(link: string): string {
	try {
		return new URL(link).hostname.replace(/^www\./, "");
	} catch {
		return "source";
	}
}

export function SourceLine({ text }: { text: string }) {
	const { label, links } = sourceParts(text);
	return (
		<div className="flex min-w-0 flex-col gap-1">
			{label && (
				<Text as="p" role="body" tone="secondary" className="m-0 break-words">
					{label}
				</Text>
			)}
			{links.length > 0 && (
				<div className="flex flex-wrap gap-x-3 gap-y-1">
					{links.map((link, index) => (
						<Link
							key={link}
							href={link}
							target="_blank"
							rel="noopener noreferrer"
							className="inline-flex items-center gap-1 type-tedix-label"
						>
							Open {hostOf(link)}
							{links.length > 1 ? ` (${index + 1})` : ""}
							<ArrowSquareOut aria-hidden className="size-3.5" />
						</Link>
					))}
				</div>
			)}
		</div>
	);
}

export function ReasonPicker({
	chips,
	allChips,
	selected,
	onToggle,
	note,
	onNote,
}: {
	chips: { useful: readonly string[]; notUseful: readonly string[] };
	allChips: readonly string[];
	selected: readonly string[];
	onToggle: (chip: string) => void;
	note: string;
	onNote: (value: string) => void;
}) {
	const chip = (value: string) => (
		<Button
			key={value}
			size="sm"
			variant={selected.includes(value) ? "secondary" : "outline"}
			aria-pressed={selected.includes(value)}
			onClick={() => onToggle(value)}
			title={`Key ${allChips.indexOf(value) + 1}`}
			className="rounded-full!"
		>
			{selected.includes(value) && <CheckCircle aria-hidden weight="fill" />}
			{value}
		</Button>
	);
	return (
		<fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
			<legend className="sr-only">Reason (optional)</legend>
			<div className="flex flex-wrap gap-1.5">
				{chips.notUseful.map(chip)}
				{chips.useful.map(chip)}
			</div>
			<Input
				size="sm"
				aria-label="Reason in your words (optional)"
				placeholder="Add a reason (optional)"
				value={note}
				onChange={(event) => onNote(event.target.value)}
				maxLength={300}
			/>
		</fieldset>
	);
}

/** "Stop showing… Why: …" splits into the change and its reason. */
export function splitWhy(text: string): { change: string; why: string } {
	const at = text.search(/\bWhy:/);
	if (at <= 0) return { change: text, why: "" };
	return { change: text.slice(0, at).trim(), why: text.slice(at).trim() };
}

export function Details({
	summary,
	children,
}: {
	summary: string;
	children: ReactNode;
}) {
	return (
		<FeedDeckDisclosure title={summary} keepMounted={false}>
			<div className="flex flex-col gap-1 pt-1">{children}</div>
		</FeedDeckDisclosure>
	);
}
