import { DecisionContextSection } from "@/components/decision-context-section";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import {
	Popover,
	PopoverContent,
	PopoverTitle,
} from "@/components/kumo/popover";
import type { CardRevisionsState } from "@/components/use-card-revisions";
import type { CardRevisionTarget } from "@/components/card-revision-panel";

export function CardRevisionSelectionPopover({
	state,
}: {
	state: CardRevisionsState;
}) {
	const {
		selection,
		selectionOpen,
		setSelection,
		selectionDialog,
		options,
		addComment,
		comment,
		setComment,
		commentLimitReached,
	} = state;
	const canAddComment = !commentLimitReached && Boolean(comment.trim());
	return (
		<Popover
			open={selectionOpen}
			onOpenChange={(nextOpen) => {
				if (!nextOpen) {
					window.getSelection()?.removeAllRanges();
					setSelection(null);
				}
			}}
		>
			{selection && (
				<PopoverContent
					anchor={{
						getBoundingClientRect: () =>
							new DOMRect(selection.left, selection.top, 0, 0),
					}}
					side="bottom"
					align="start"
					sideOffset={0}
					className="w-80"
					initialFocus={false}
					finalFocus={false}
				>
					<div
						ref={selectionDialog}
						tabIndex={-1}
						aria-label="Comment on selected text"
						className="grid gap-2"
					>
						<PopoverTitle className="sr-only">
							Comment on selected text
						</PopoverTitle>
						<p className="type-tedix-caption line-clamp-2 break-words">
							“{selection.anchor.quote}”
						</p>
						<div className="flex flex-wrap gap-2">
							{options.map((chip) => (
								<Button
									key={chip}
									variant="outline"
									size="sm"
									disabled={commentLimitReached}
									onClick={() => addComment(chip)}
								>
									{chip}
								</Button>
							))}
						</div>
						<Input
							aria-label="Comment on selection"
							placeholder="Comment…"
							value={comment}
							onChange={(event) => setComment(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter" && canAddComment) {
									event.preventDefault();
									addComment();
								}
							}}
						/>
						<div className="flex gap-2">
							<Button
								size="sm"
								disabled={!canAddComment}
								onClick={() => addComment()}
							>
								Add comment
							</Button>
							<Button
								size="sm"
								variant="ghost"
								onClick={() => setSelection(null)}
							>
								Close
							</Button>
						</div>
						{commentLimitReached && (
							<p className="type-tedix-caption text-kumo-subtle">
								You can add up to 20 comments
							</p>
						)}
					</div>
				</PopoverContent>
			)}
		</Popover>
	);
}

export function CardRevisionActions({
	state,
	disabled,
	agentName,
}: {
	state: CardRevisionsState;
	disabled: boolean;
	agentName: string;
}) {
	const {
		changes,
		revising,
		open,
		setOpen,
		regenerate,
		current,
		history,
		regenerated,
		anchors,
		setAnchors,
		options,
		chips,
		setChips,
		input,
		instruction,
		setInstruction,
	} = state;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="outline"
					disabled={disabled || changes.isPending || revising}
					onClick={() => setOpen(!open)}
				>
					Ask for changes
				</Button>
				<Button
					variant="outline"
					disabled={
						disabled || changes.isPending || revising || regenerate.isPending
					}
					onClick={() => regenerate.mutate()}
				>
					{regenerate.isPending ? "Regenerating…" : "Regenerate"}
				</Button>
				{current && (
					<span className="text-kumo-subtle">Version {current.revision}</span>
				)}
				{revising && (
					<p role="status">
						Revising… Your feedback goes to the agent that owns this card.
					</p>
				)}
				{!revising && history.data?.pages[0]?.stalled && (
					<p role="status">
						The agent that owns this card has not applied your last change
						request. Decide on this version or ask again.
					</p>
				)}
			</div>
			{regenerated && (
				<p role="status">
					Card text regenerated. {regenerated.title}{" "}
					{regenerated.recommendation}
				</p>
			)}
			{open && (
				<div className="grid gap-2">
					<ol className="grid gap-2" aria-label="Comments to send">
						{anchors.map((anchor, index) => (
							<Surface render={<li />} key={index} className="p-3">
								<p className="type-tedix-caption break-words">
									{index + 1}. “{anchor.quote}”
								</p>
								<div className="flex items-center justify-between gap-2">
									<span>{anchor.chip ?? anchor.note}</span>
									<Button
										variant="ghost"
										size="sm"
										aria-label={`Remove comment ${index + 1}`}
										onClick={() =>
											setAnchors(anchors.filter((_, i) => i !== index))
										}
									>
										Remove
									</Button>
								</div>
							</Surface>
						))}
					</ol>
					<div className="flex flex-wrap gap-2" aria-label="Suggested changes">
						{options.map((chip) => (
							<Button
								key={chip}
								variant={chips.includes(chip) ? "secondary" : "outline"}
								aria-pressed={chips.includes(chip)}
								disabled={changes.isPending}
								onClick={() =>
									setChips(
										chips.includes(chip)
											? chips.filter((value) => value !== chip)
											: [...chips, chip],
									)
								}
							>
								{chip}
							</Button>
						))}
					</div>
					<Input
						ref={input}
						aria-label="What should change?"
						placeholder="What should change?"
						value={instruction}
						disabled={changes.isPending}
						onChange={(event) => setInstruction(event.target.value)}
						onKeyDown={(event) => {
							if (
								event.key === "Enter" &&
								(event.metaKey || event.ctrlKey) &&
								(instruction.trim() || anchors.length || chips.length) &&
								!changes.isPending
							) {
								event.preventDefault();
								changes.mutate();
							}
						}}
					/>
					<div className="flex gap-2">
						<Button
							disabled={
								(!instruction.trim() && !anchors.length && !chips.length) ||
								changes.isPending
							}
							onClick={() => changes.mutate()}
						>
							Send to {agentName}
						</Button>
						<Button
							variant="ghost"
							disabled={changes.isPending}
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
					</div>
				</div>
			)}
		</>
	);
}

export function CardRevisionStyle({
	state,
	target,
	disabled,
	contentKind,
}: {
	state: CardRevisionsState;
	target: CardRevisionTarget;
	disabled: boolean;
	contentKind: "email" | "plan" | "text";
}) {
	const {
		current,
		previous,
		revising,
		justThisRevision,
		setJustThisRevision,
		rules,
		remember,
		reviewRule,
	} = state;
	return (
		<>
			{current &&
				current.revision > 1 &&
				previous &&
				current.body !== previous.body &&
				!revising &&
				justThisRevision !== current.revision &&
				!rules.some(
					(rule) =>
						rule.sourceRequestId === target.requestId &&
						rule.sourceRevision === current.revision,
				) && (
					<div className="grid gap-2 type-tedix-caption">
						<p>Always do it this way?</p>
						<div className="flex flex-wrap gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={disabled || remember.isPending}
								onClick={() => remember.mutate()}
							>
								{contentKind === "email"
									? "Yes, for all emails"
									: contentKind === "plan"
										? "Yes, for all plans"
										: "Yes, for written cards"}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => setJustThisRevision(current.revision)}
							>
								Just this one
							</Button>
						</div>
					</div>
				)}
			{rules.length > 0 && (
				<DecisionContextSection title="Your writing rules" sectionId="why">
					<ul className="grid gap-3">
						{rules.map((rule) => (
							<li key={rule.id} className="grid gap-2">
								<p>{rule.text}</p>
								<div className="flex gap-2">
									<Button
										variant="ghost"
										size="sm"
										disabled={disabled || reviewRule.isPending}
										onClick={() =>
											reviewRule.mutate({
												ruleId: rule.id,
												decision: "not_true",
											})
										}
									>
										Not true
									</Button>
									<Button
										variant="outline"
										size="sm"
										disabled={disabled || reviewRule.isPending}
										onClick={() =>
											reviewRule.mutate({ ruleId: rule.id, decision: "keep" })
										}
									>
										Keep
									</Button>
								</div>
							</li>
						))}
					</ul>
				</DecisionContextSection>
			)}
		</>
	);
}
