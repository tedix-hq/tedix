import {
	ArrowLeft,
	ArrowRight,
	CheckCircle,
	Circle,
	PencilSimple,
} from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Textarea } from "@/components/kumo/textarea";
import { cn } from "@/lib/utils";
import { CardContext, CardSaveFooter } from "./shared-review-card-sections";
import {
	DECISIONS,
	isDirty,
	isReviewed,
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
	const dirty = isDirty(draft, saved);
	const upToDate = !dirty && saved.revision > 0;
	const canSave = draft.pending ? isDirty(draft, draft.pending) : !upToDate;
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
							if (canSave) onSave();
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
				<CardContext
					card={card}
					recommendation={recommendation}
					saved={saved}
				/>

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
						placeholder="No draft yet. Write a reply here if one would help."
						onChange={(e) => onChange({ reply: e.target.value })}
					/>
				</section>

				<fieldset className="m-0 grid min-w-0 gap-2 border-0 p-0">
					<legend className="mb-1 p-0 type-tedix-label font-semibold text-kumo-default">
						Your decision
					</legend>
					<SegmentedControl
						ariaLabel="Your decision"
						compact
						fill
						value={draft.decision}
						options={DECISIONS}
						onValueChange={(decision) => onChange({ decision })}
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
						placeholder="One sentence: why, or what to change"
						onChange={(e) => onChange({ reason: e.target.value })}
					/>
				</div>
			</div>

			<CardSaveFooter
				saveStatus={draft.save}
				saved={saved}
				dirty={dirty}
				canSave={canSave}
				onSave={onSave}
				onReload={onReload}
			/>
		</Surface>
	);
}
