import { ArrowSquareOut, CheckCircle } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { formatDateTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import {
	DECISION_LABEL,
	EFFORT_VARIANT,
	recommendationVariant,
	type Card,
	type Draft,
	type Saved,
} from "./shared-review-state";

export function CardContext({
	card,
	recommendation,
	saved,
}: {
	card: Card;
	recommendation: { recommendation: string | null; rationale: string };
	saved: Saved;
}) {
	return (
		<>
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
						Effort says how much work a reply takes. It does not mean the thread
						is suitable to reply to.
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
		</>
	);
}

export function CardSaveFooter({
	saveStatus,
	saved,
	dirty,
	canSave,
	onSave,
	onReload,
}: {
	saveStatus: Draft["save"];
	saved: Saved;
	dirty: boolean;
	canSave: boolean;
	onSave: () => void;
	onReload: () => void;
}) {
	const busy = saveStatus === "saving";
	const justSaved = saveStatus === "saved" && !dirty;
	const savedAt = saved.updatedAt ? new Date(saved.updatedAt) : null;
	const savedTime = savedAt
		? formatDateTime(savedAt, { timeStyle: "medium" })
		: "just now";
	const savedDate = savedAt ? formatDateTime(savedAt) : "earlier";

	return (
		<footer className="sticky bottom-0 grid shrink-0 gap-2 rounded-b-xl border-t border-kumo-line bg-kumo-elevated px-4 py-3 lg:static">
			{saveStatus === "newRound" && (
				<Alert variant="warning">
					<AlertTitle>A new review round is ready</AlertTitle>
					<AlertDescription>
						This link now shows newer suggestions. Copy your text if you need
						it, then reload the page.
					</AlertDescription>
				</Alert>
			)}
			{saveStatus === "conflict" && (
				<Alert variant="warning">
					<AlertTitle>Someone saved a newer version</AlertTitle>
					<AlertDescription>
						Your text is still here. Load the latest version, then save again if
						you want to replace it.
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
			{saveStatus === "error" && (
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
				<Button disabled={!canSave} onClick={onSave}>
					{busy && !canSave ? (
						"Saving…"
					) : !canSave ? (
						<>
							<CheckCircle aria-hidden size={14} weight="fill" /> Saved
						</>
					) : (
						"Save feedback"
					)}
				</Button>
			</div>
		</footer>
	);
}
