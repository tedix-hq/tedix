import { formatDateTime } from "@/lib/time";
import { Text } from "@/components/kumo/text";
import {
	ArrowLeft,
	ArrowRight,
	ArrowSquareOut,
	CheckCircle,
	Circle,
	PencilSimple,
} from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Textarea } from "@/components/kumo/textarea";
import { cn } from "@/lib/utils";
import {
	DECISION_LABEL,
	DECISIONS,
	EFFORT_VARIANT,
	isDirty,
	isReviewed,
	recommendationVariant,
	type Card,
	type Draft,
	type Saved,
} from "./shared-review-state";

export function StatusIcon({ saved, dirty }: { saved: Saved; dirty: boolean }) {
	if (dirty)
		return (
			<PencilSimple
				aria-hidden
				size={16}
				className="mt-0.5 shrink-0 text-kumo-warning"
			/>
		);
	if (isReviewed(saved))
		return (
			<CheckCircle
				aria-hidden
				size={16}
				weight="fill"
				className="mt-0.5 shrink-0 text-kumo-success"
			/>
		);
	return (
		<Circle
			aria-hidden
			size={16}
			className="mt-0.5 shrink-0 text-kumo-subtle"
		/>
	);
}

export function CardDetail({
	card,
	recommendation,
	draft,
	saved,
	position,
	total,
	className,
	onBack,
	onStep,
	onChange,
	onSave,
	onReload,
}: {
	card: Card;
	recommendation: { recommendation: string | null; rationale: string };
	draft: Draft;
	saved: Saved;
	position: number;
	total: number;
	className: string;
	onBack: () => void;
	onStep: (delta: number) => void;
	onChange: (patch: Partial<Saved>) => void;
	onSave: () => void;
	onReload: () => void;
}) {
	const busy = draft.save === "saving";
	const dirty = isDirty(draft, saved);
	const upToDate = !dirty && saved.revision > 0;
	const justSaved = draft.save === "saved" && !dirty;
	const savedAt = saved.updatedAt ? new Date(saved.updatedAt) : null;
	const savedTime = savedAt
		? formatDateTime(savedAt, { timeStyle: "medium" })
		: "just now";
	const savedDate = savedAt ? formatDateTime(savedAt) : "earlier";
	const replyChanged = draft.reply !== card.draft;
	return (
		<Surface
			tier="panel"
			render={
				<article
					aria-labelledby={`review-card-${card.id}`}
					onKeyDown={(event) => {
						if ((event.metaKey || event.ctrlKey) && event.key === "s") {
							event.preventDefault();
							if (!busy && !upToDate) onSave();
						}
					}}
				/>
			}
			className={cn("flex-col lg:min-h-0 lg:overflow-hidden", className)}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-kumo-line px-3 py-2">
				<Button
					variant="ghost"
					size="sm"
					className="lg:hidden"
					onClick={onBack}
				>
					<ArrowLeft size={14} aria-hidden /> All suggestions
				</Button>
				<span className="type-tedix-caption text-kumo-subtle max-lg:hidden">
					Suggestion {position + 1} of {total}
				</span>
				<span className="flex items-center gap-1">
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Previous suggestion"
						disabled={position <= 0}
						onClick={() => onStep(-1)}
					>
						<ArrowLeft size={14} aria-hidden />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Next suggestion"
						disabled={position >= total - 1}
						onClick={() => onStep(1)}
					>
						<ArrowRight size={14} aria-hidden />
					</Button>
				</span>
			</div>

			<div className="grid flex-1 content-start gap-5 p-4 sm:p-5 lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain">
				<header className="grid gap-2">
					<Text
						as="h3"
						role="section"
						weight="semibold"
						tone="strong"
						id={`review-card-${card.id}`}
						className="m-0"
					>
						{card.title}
					</Text>
					<div className="flex flex-wrap items-center gap-1.5">
						{recommendation.recommendation && (
							<Badge
								variant={recommendationVariant(recommendation.recommendation)}
							>
								Suggested: {recommendation.recommendation}
							</Badge>
						)}
						<Badge variant={EFFORT_VARIANT[card.effort]}>
							{card.effort} effort
						</Badge>
						<Badge variant="secondary">
							{saved.revision > 0
								? `Your decision: ${DECISION_LABEL[saved.decision]}`
								: "Not reviewed yet"}
						</Badge>
					</div>
					<Link
						className="inline-flex w-fit items-center gap-1 type-tedix-label font-medium"
						href={card.url}
						target="_blank"
						rel="noopener noreferrer"
					>
						Open original conversation
						<ArrowSquareOut size={14} aria-hidden />
					</Link>
				</header>

				{recommendation.rationale && (
					<section className="grid gap-1">
						<h4 className="m-0 type-tedix-label font-semibold text-kumo-default">
							Why this suggestion
						</h4>
						<p className="m-0 whitespace-pre-wrap type-tedix-body leading-relaxed text-kumo-default">
							{recommendation.rationale}
						</p>
						<p className="m-0 type-tedix-caption text-kumo-subtle">
							Effort says how much work a reply takes. It does not mean the
							thread is suitable to reply to.
						</p>
					</section>
				)}

				{card.checks.length > 0 && (
					<Alert variant="warning" className="gap-1 p-3">
						<h4 className="m-0 type-tedix-label font-semibold text-kumo-warning">
							Still to check
						</h4>
						<ul className="m-0 grid list-disc gap-1 pl-5 type-tedix-body text-kumo-default">
							{card.checks.map((check, index) => (
								<li key={index}>{check}</li>
							))}
						</ul>
					</Alert>
				)}

				{card.evidence.length > 0 && (
					<section className="grid gap-1">
						<h4 className="m-0 type-tedix-label font-semibold text-kumo-default">
							Sources
						</h4>
						<ul className="m-0 flex flex-wrap gap-2 p-0">
							{card.evidence.map((source, index) => (
								<li key={index} className="list-none">
									<Button
										variant="outline"
										size="sm"
										className="gap-1"
										render={
											<Link
												variant="plain"
												href={source.url}
												target="_blank"
												rel="noopener noreferrer"
											/>
										}
									>
										{source.label}
										<ArrowSquareOut size={12} aria-hidden />
									</Button>
								</li>
							))}
						</ul>
					</section>
				)}

				<section className="grid gap-2">
					<div className="flex flex-wrap items-baseline justify-between gap-2">
						<Label
							htmlFor={`reply-${card.id}`}
							className="type-tedix-label font-semibold text-kumo-default"
						>
							Suggested reply
						</Label>
						{replyChanged && (
							<Button
								variant="ghost"
								size="xs"
								disabled={busy}
								onClick={() => onChange({ reply: card.draft })}
							>
								Restore original draft
							</Button>
						)}
					</div>
					<Textarea
						id={`reply-${card.id}`}
						aria-label={`Reply for ${card.title}`}
						rows={6}
						value={draft.reply}
						maxLength={8000}
						disabled={busy}
						placeholder="No draft yet. Write a reply here if one would help."
						onChange={(e) => onChange({ reply: e.target.value })}
					/>
				</section>

				<fieldset
					disabled={busy}
					className="m-0 grid min-w-0 gap-2 border-0 p-0"
				>
					<legend className="mb-1 p-0 type-tedix-label font-semibold text-kumo-default">
						Your decision
					</legend>
					<SegmentedControl
						ariaLabel="Your decision"
						compact
						fill
						value={draft.decision}
						options={DECISIONS}
						onValueChange={(decision) => {
							if (!busy) onChange({ decision });
						}}
					/>
					<p className="m-0 type-tedix-caption text-kumo-subtle">
						“Looks good” records your opinion only. It does not post anything or
						start any research.
					</p>
				</fieldset>

				<div className="grid gap-2">
					<Label
						htmlFor={`reason-${card.id}`}
						showOptional
						className="type-tedix-label font-semibold text-kumo-default"
					>
						Feedback
					</Label>
					<Input
						id={`reason-${card.id}`}
						aria-label={`Feedback for ${card.title}`}
						value={draft.reason}
						maxLength={4000}
						disabled={busy}
						placeholder="One sentence: why, or what to change"
						onChange={(e) => onChange({ reason: e.target.value })}
					/>
				</div>
			</div>

			<footer className="sticky bottom-0 grid shrink-0 gap-2 rounded-b-xl border-t border-kumo-line bg-kumo-elevated px-4 py-3 lg:static">
				{draft.save === "newRound" && (
					<Alert variant="warning">
						<AlertTitle>A new review round is ready</AlertTitle>
						<AlertDescription>
							This link now shows newer suggestions. Copy your text if you need
							it, then reload the page.
						</AlertDescription>
					</Alert>
				)}
				{draft.save === "conflict" && (
					<Alert variant="warning">
						<AlertTitle>Someone saved a newer version</AlertTitle>
						<AlertDescription>
							Your text is still here. Load the latest version, then save again
							if you want to replace it.
							<Button
								className="mt-2"
								variant="secondary"
								size="sm"
								onClick={onReload}
							>
								Load latest version
							</Button>
						</AlertDescription>
					</Alert>
				)}
				{draft.save === "error" && (
					<Alert variant="destructive">
						<AlertTitle>Could not save</AlertTitle>
						<AlertDescription>
							Sharing may have ended or your connection dropped. Copy your text
							before leaving this page, then try again.
						</AlertDescription>
					</Alert>
				)}
				<div className="flex flex-wrap items-center justify-between gap-3">
					<span
						role="status"
						className={cn(
							"flex min-w-0 flex-1 items-center gap-1.5 type-tedix-body",
							justSaved
								? "font-medium text-kumo-success"
								: dirty
									? "text-kumo-warning"
									: "text-kumo-subtle",
						)}
					>
						{justSaved && <CheckCircle aria-hidden size={16} weight="fill" />}
						{busy
							? "Saving…"
							: justSaved
								? `Feedback saved at ${savedTime}. Nothing was posted.`
								: dirty
									? "Unsaved changes"
									: saved.revision > 0
										? `Last saved ${savedDate}.`
										: "Not reviewed yet."}
					</span>
					{/* With nothing new to save, the button says so instead of
					    silently saving the same feedback again. */}
					<Button disabled={busy || upToDate} onClick={onSave}>
						{busy ? (
							"Saving…"
						) : upToDate ? (
							<>
								<CheckCircle aria-hidden size={14} weight="fill" /> Saved
							</>
						) : (
							"Save feedback"
						)}
					</Button>
				</div>
			</footer>
		</Surface>
	);
}
