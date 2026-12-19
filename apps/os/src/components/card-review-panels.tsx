import { CardReviewBrowser } from "./card-review-browser";
import {
	ArrowArcLeft,
	ArrowSquareOut,
	CheckCircle,
} from "@phosphor-icons/react";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import type {
	PendingRule,
	ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";
import { plainWhy } from "@tedix/api-contract/utils/card-review";
import { resultParts } from "@tedix/api-contract/utils/card-review-run";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { workspaceSchedulesQueryOptions } from "@/lib/query-options/workspaces";
import { decisionText } from "@/shared/os-copy-decisions";
import { relativeTime } from "@/lib/time";
import { OS_COPY } from "@/shared/os-copy";
import type {
	CardReadFailure,
	DecidedEntry,
	UndoEntry,
} from "./card-review-state";
import { Details, splitWhy } from "./card-review-swipe-card";

export function CardReadNotice({
	failures,
	retrying,
	onRetry,
}: {
	failures: CardReadFailure[];
	retrying: boolean;
	onRetry: () => void;
}) {
	const labels = [...new Set(failures.map((f) => f.label))].join(", ");
	const denied = failures.filter((f) => f.denied);
	const named = denied
		.map((f) =>
			f.sheet ? `the sheet “${f.sheet}”` : `the workspace for ${f.label}`,
		)
		.join(", ");
	return (
		<LoadError
			title={`Cards from ${labels} didn't load`}
			help={
				denied.length > 0
					? `You can't open ${named}. Ask its owner to share it with you, or remove it from this app's settings. Access to a workspace does not include its restricted sheets.`
					: "Tedix couldn't reach them. Try again in a moment."
			}
			error={failures[0]?.error}
			retrying={retrying}
			onRetry={onRetry}
		/>
	);
}

/** A run_skill Do it that stopped because the owner has not allowed organising. */
export type NeedsAccess = {
	cardKey: string;
	workspaceId: string;
	resourceId: string | null;
	providerName: string;
	/** The chosen action and its reason, run again once organising is allowed. */
	label: string;
	reason: string;
};

/** A deck card shows this as a step to take, not as a failed save. */
export class AllowOrganisingStep extends Error {
	override name = "DecisionStepRequired";
}

/**
 * Every open card at once, read-only. Tapping a row puts that card on screen
 * without the skip a K would have written; Back returns to the queue's top.
 */
export function WaitingList({
	queue,
	cards,
	sources,
	now,
	onOpen,
	onBack,
}: {
	queue: readonly ReviewCard[];
	cards: readonly ReviewCard[];
	sources: readonly CardReviewSource[];
	now: Date;
	onOpen: (cardKey: string) => void;
	onBack: () => void;
}) {
	const [inspect, setInspect] = useState(false);
	const waiting = [...queue].sort((a, b) =>
		a.runCreatedAt === b.runCreatedAt
			? a.key.localeCompare(b.key)
			: a.runCreatedAt.localeCompare(b.runCreatedAt),
	);
	if (inspect)
		return (
			<CardReviewBrowser
				cards={cards}
				sources={sources}
				onBack={() => setInspect(false)}
			/>
		);
	return (
		<section
			aria-label={decisionText("Waiting")}
			data-card-review-waiting
			className="flex flex-col gap-2"
		>
			<div className="flex items-center justify-between gap-2">
				<Text as="h3" role="section" className="m-0">
					{decisionText("Everything waiting")}
				</Text>
				<Button size="sm" variant="ghost" onClick={onBack}>
					{decisionText("Back")}
				</Button>
			</div>
			<Button size="sm" variant="ghost" onClick={() => setInspect(true)}>
				Inspect all cards
			</Button>
			{waiting.map((item) => (
				<Button
					key={item.key}
					type="button"
					variant="outline"
					multiline
					onClick={() => onOpen(item.key)}
					className="w-full min-w-0 flex-col items-stretch gap-1 p-4 text-left whitespace-normal"
				>
					<span className="flex min-w-0 items-baseline justify-between gap-2">
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="truncate"
						>
							{`${item.sourceLabel} · ${item.sheetTitle} · #${item.number}`}
						</Text>
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="shrink-0"
						>
							{relativeTime(item.runCreatedAt, now)}
						</Text>
					</span>
					<Text as="span" className="min-w-0">
						{item.action || plainWhy(item.why) || item.sourceText}
					</Text>
					{item.timing && (
						<Text as="span" role="caption" tone="secondary">
							{OS_COPY.feed.waiting}: {item.timing}
						</Text>
					)}
				</Button>
			))}
		</section>
	);
}

/** What the last run_skill Do it did, with its Work item when it filed one. */
export function LastResult({
	number,
	label,
	result,
}: {
	number: string;
	label: string;
	result: string;
}) {
	const parts = resultParts(result);
	return (
		<Text
			as="p"
			role="label"
			tone={parts.failed ? "error" : "secondary"}
			className="m-0"
			aria-live="polite"
			data-card-review-last-result
		>
			#{number} {label}: {parts.text}
			{parts.workHref && (
				<>
					{" "}
					<Link href={parts.workHref}>Open the Work Item</Link>
				</>
			)}
		</Text>
	);
}

/**
 * The owner's own click that lets the source's skills organise their account
 * (archive, label, mark read, unsubscribe, draft replies). It never sends or
 * deletes, and the account's row in the workspace can take it back.
 */
export function AllowOrganising({
	access,
	onAllowed,
}: {
	access: NeedsAccess;
	onAllowed: () => void;
}) {
	const queryClient = useQueryClient();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const name = access.providerName;
	const allow = async () => {
		if (!access.resourceId) return;
		setPending(true);
		setError(null);
		try {
			await osApi.osWorkspaces.schedules.setPersonalAccess({
				workspaceId: access.workspaceId,
				resourceId: access.resourceId,
				level: "organise",
			});
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: workspaceSchedulesQueryOptions(access.workspaceId).queryKey,
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.personalResourceDelegations.list.key(),
				}),
			]);
			toast.success(`Tedix can now organise your ${name}.`);
			onAllowed();
		} catch (failure) {
			setError(errorMessage(failure, "Try again in a moment."));
		} finally {
			setPending(false);
		}
	};
	return (
		<Alert variant="warning" data-card-review-allow-organising>
			<AlertTitle>Allow organising first</AlertTitle>
			<AlertDescription>
				<span className="flex flex-col items-start gap-2">
					<span>
						This action changes your {name}. Tedix can read it now, but not
						organise it.
					</span>
					{access.resourceId ? (
						<Button
							size="sm"
							variant="secondary"
							disabled={pending}
							onClick={() => void allow()}
						>
							Let this organise my {name} (archive, label, unsubscribe; never
							sends or deletes)
						</Button>
					) : (
						<span>
							Attach your {name} to{" "}
							<Link href={`/workspace/${access.workspaceId}`}>
								this workspace
							</Link>{" "}
							first (Add source, then Attach resource).
						</span>
					)}
					{error && <span role="alert">{error}</span>}
				</span>
			</AlertDescription>
		</Alert>
	);
}

export function UndoButton({
	undo,
	busy,
	onUndo,
}: {
	undo: UndoEntry | null;
	busy: boolean;
	onUndo: () => void;
}) {
	if (!undo) return null;
	return (
		<Button
			size="sm"
			variant="ghost"
			icon={<ArrowArcLeft aria-hidden />}
			onClick={onUndo}
			disabled={busy}
			aria-keyshortcuts="Z"
		>
			Undo: {undo.label.toLowerCase()}
		</Button>
	);
}

export function PendingRules({
	rules,
	onDecide,
}: {
	rules: readonly PendingRule[];
	onDecide: (rule: PendingRule, status: "accepted" | "rejected") => void;
}) {
	return (
		<section
			aria-label={decisionText("Suggested changes")}
			className="flex flex-col gap-2 rounded-2xl border border-kumo-line bg-kumo-tint p-3"
		>
			<Text as="h3" role="label" tone="strong" className="m-0">
				{rules.length === 1
					? decisionText("Suggested change")
					: decisionText("Suggested changes")}
			</Text>
			{rules.map((rule) => {
				const { change, why } = splitWhy(rule.text);
				return (
					<div key={rule.key} className="flex flex-col gap-2">
						<Text as="p" role="body" className="m-0">
							{change}
						</Text>
						{why && (
							<Text as="p" role="body" tone="secondary" className="m-0">
								{why}
							</Text>
						)}
						<div className="flex flex-wrap items-center gap-2">
							<Button size="sm" onClick={() => onDecide(rule, "accepted")}>
								{decisionText("Yes, change it")}
							</Button>
							<Button
								size="sm"
								variant="outline"
								onClick={() => onDecide(rule, "rejected")}
							>
								{decisionText("No, keep as is")}
							</Button>
						</div>
						<Details summary={decisionText("Details")}>
							<Text as="p" role="caption" tone="secondary" className="m-0">
								{rule.sourceLabel} rule {rule.id}
							</Text>
						</Details>
					</div>
				);
			})}
		</section>
	);
}

export function CaughtUp({
	reviewed,
	toDo,
	snoozed,
	hasCards,
	undo,
	busy,
	onUndo,
	decided,
	onReopen,
	nextRun,
	hiddenOpen,
	channel,
	onShowAll,
	sheets,
}: {
	reviewed: number;
	toDo: number;
	snoozed: number;
	hasCards: boolean;
	undo: UndoEntry | null;
	busy: boolean;
	onUndo: () => void;
	decided: readonly DecidedEntry[];
	onReopen: (entry: DecidedEntry) => void;
	/** The next factory run, formatted; null when none is due, undefined while unknown. */
	nextRun: string | null | undefined;
	/** Open cards this view filtered out. */
	hiddenOpen: number;
	channel: string | null;
	onShowAll: () => void;
	sheets: readonly (readonly [outputId: string, title: string])[];
}) {
	const summary = [
		reviewed > 0 ? `${reviewed} reviewed` : null,
		toDo > 0 ? `${toDo} to do` : null,
		snoozed > 0 ? `${snoozed} snoozed` : null,
	].filter(Boolean);
	return (
		<div
			role="status"
			data-card-review-done
			className="card-review-card flex flex-col items-center gap-2 rounded-2xl border border-kumo-line bg-kumo-elevated px-4 py-10 text-center"
		>
			<CheckCircle
				aria-hidden
				className="size-10 text-kumo-success"
				weight="fill"
			/>
			<Text as="h3" role="section" className="m-0">
				{hasCards
					? decisionText("All caught up")
					: decisionText("No cards yet")}
			</Text>
			<Text as="p" role="body" tone="secondary" className="m-0">
				{summary.length > 0
					? summary.join(" · ")
					: hasCards
						? decisionText("Every card here has a verdict.")
						: decisionText("New cards appear here after the next factory run.")}
			</Text>
			{nextRun !== undefined && (
				<Text
					as="p"
					role="caption"
					tone="secondary"
					className="m-0"
					data-card-review-next-run
				>
					{nextRun
						? `New cards arrive with the next factory run, ${nextRun}.`
						: "No factory run is scheduled; new cards arrive when one runs."}
				</Text>
			)}
			<UndoButton undo={undo} busy={busy} onUndo={onUndo} />
			{hiddenOpen > 0 && (
				<div data-card-review-filtered className="flex flex-col gap-1">
					<Text as="p" role="body" className="m-0">
						{channel
							? `Showing only ${channel} cards. ${hiddenOpen} more open ${hiddenOpen === 1 ? "card is" : "cards are"} filtered out.`
							: `${hiddenOpen} more open ${hiddenOpen === 1 ? "card is" : "cards are"} not shown here.`}
					</Text>
					<div className="flex flex-wrap justify-center gap-1">
						{channel && (
							<Button size="sm" variant="ghost" onClick={onShowAll}>
								Show all cards
							</Button>
						)}
						{sheets.map(([outputId, title]) => (
							<Link
								key={outputId}
								href={`/outputs/${outputId}`}
								className="inline-flex items-center gap-1 type-tedix-control"
							>
								{`Open ${title}`}
								<ArrowSquareOut aria-hidden className="size-3.5" />
							</Link>
						))}
					</div>
				</div>
			)}
			{decided.length > 0 && (
				<section
					aria-label="Decided just now"
					data-card-review-decided
					className="flex w-full flex-col gap-1 pt-2 text-left"
				>
					<Text as="h4" role="label" tone="secondary" className="m-0">
						Decided just now
					</Text>
					{decided.map((entry) => (
						<div
							key={entry.cardKey}
							className="flex min-w-0 items-center justify-between gap-2 border-t border-kumo-line pt-1"
						>
							<span className="flex min-w-0 flex-col">
								<Text as="span" className="truncate">
									{entry.title}
								</Text>
								<Text as="span" role="caption" tone="secondary">
									{entry.label}
								</Text>
							</span>
							<Button
								size="sm"
								variant="ghost"
								className="shrink-0"
								disabled={busy}
								aria-label={`Reopen: ${entry.title}`}
								onClick={() => onReopen(entry)}
							>
								Reopen
							</Button>
						</div>
					))}
				</section>
			)}
		</div>
	);
}
