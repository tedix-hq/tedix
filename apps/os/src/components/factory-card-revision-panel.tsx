import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { useEffect, useState, useContext, useRef } from "react";
import { DecisionAttentionContext } from "./decision-attention-context";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
	useQueries,
} from "@tanstack/react-query";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import {
	cellText,
	columnIndex,
	type ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";
import {
	credentialCard,
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { cardRevisionDiff } from "@/lib/card-revision-diff";
import { LoadingArea } from "@/components/loading-area";

/** True when the card's draft can be rewritten by its source's writing skill. */
export function canReviseFactoryCard(
	card: ReviewCard,
	source: CardReviewSource,
) {
	return Boolean(
		card.draft &&
		source.columns.draft &&
		source.run &&
		!credentialCard(`${card.action} ${card.draft}`),
	);
}

/**
 * Ask the source's writing skill for a new version of the card's draft, or
 * restore an earlier one. Each round is a new revision of the same sheet.
 */
export async function requestFactoryCardRevision(
	cardKey: string,
	expectedRevision: number,
	change: { instruction?: string; restoreRevision?: number },
) {
	const cardId = `factory:${cardKey}`;
	if (change.restoreRevision)
		return osApi.attention.decideDeckCard({
			decision: {
				kind: "factory_restore",
				cardId,
				expectedRevision,
				restoreRevision: change.restoreRevision,
			},
		});
	const instruction = change.instruction?.trim() ?? "";
	if (containsCardSecret(instruction)) throw new Error(CARD_SECRET_MESSAGE);
	return osApi.attention.decideDeckCard({
		decision: {
			kind: "factory_changes",
			cardId,
			expectedRevision,
			instruction,
		},
	});
}

export function FactoryCardRevisionPanel({
	card,
	source,
	revision,
	onPending,
}: {
	card: ReviewCard;
	source: CardReviewSource;
	revision: number;
	onPending: (pending: boolean) => void;
}) {
	const client = useQueryClient();
	const attention = useContext(DecisionAttentionContext);
	const mountedAt = useRef(Date.now());
	const [open, setOpen] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [comparisonCount, setComparisonCount] = useState(2);
	const [instruction, setInstruction] = useState("");
	const [optimistic, setOptimistic] = useState(false);
	const history = useInfiniteQuery({
		...osQuery.osWorkspaces.outputs.history.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				outputId: card.outputId,
				beforeRevision,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
		}),
		meta: LIVE_QUERY_META,
		// Only while a revision is generating: its progress announces nothing.
		refetchInterval: (query) =>
			!document.hidden &&
			(optimistic || query.state.data?.pages[0]?.pending.length)
				? 2000
				: false,
	});
	const pending =
		optimistic ||
		Boolean(
			history.data?.pages[0]?.pending.some(
				(request) => request.cardId === `factory:${card.key}`,
			),
		);
	useEffect(() => {
		onPending(pending);
		return () => onPending(false);
	}, [pending, onPending]);
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.key(),
			}),
			client.invalidateQueries({ queryKey: osQuery.attention.key() }),
		]);
	const mutate = useMutation({
		mutationFn: async (restoreRevision?: number) => {
			if (!restoreRevision) setOptimistic(true);
			const decidedAt = Date.now();
			await requestFactoryCardRevision(card.key, revision, {
				instruction,
				restoreRevision,
			});
			if (!restoreRevision)
				attention?.({
					action: "request_changes",
					intent: "change",
					signal: "edited",
					decidedAt,
					elapsedMs: decidedAt - mountedAt.current,
				});
		},
		onSuccess: async () => {
			setOpen(false);
			setInstruction("");
			await refresh();
			setOptimistic(false);
		},
		onError: () => setOptimistic(false),
	});
	const metadata = history.data?.pages.flatMap((page) => page.revisions) ?? [];
	const bodies = useQueries({
		queries: metadata.map((version, index) => ({
			...osQuery.osWorkspaces.outputs.history.queryOptions({
				input: { outputId: card.outputId, revision: version.revision },
			}),
			enabled: !version.content && (historyOpen || index < comparisonCount),
		})),
	});
	const failedBodies = bodies.filter((body) => body.isError);
	const versions = metadata
		.map((version, index) => bodies[index]?.data?.revisions[0] ?? version)
		.flatMap((version) =>
			version.content?.kind === "sheet" && source.columns.draft
				? [
						{
							revision: version.revision,
							body: cellText(
								version.content.rows[card.rowIndex]?.[
									columnIndex(version.content.columns, source.columns.draft)
								],
							),
							note: version.note,
						},
					]
				: [],
		);
	const current = versions[0];
	const previous = versions.find((version) => version.body !== current?.body);
	const comparisonLoaded = metadata
		.slice(0, comparisonCount)
		.every(
			(version, index) =>
				version.content || bodies[index]?.data?.revisions[0]?.content,
		);
	useEffect(() => {
		// Other rows can change while this card's draft stays the same.
		if (
			!historyOpen &&
			current &&
			!previous &&
			comparisonLoaded &&
			comparisonCount < metadata.length
		)
			setComparisonCount((count) => count + 1);
	}, [
		historyOpen,
		current,
		previous,
		comparisonLoaded,
		comparisonCount,
		metadata.length,
	]);
	if (
		!card.draft ||
		!source.columns.draft ||
		credentialCard(`${card.action} ${card.draft}`)
	)
		return null;
	return (
		<section className="grid gap-3" aria-label="Card revisions">
			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="outline"
					disabled={pending || mutate.isPending || !source.run}
					onClick={() => setOpen(!open)}
				>
					Ask for changes
				</Button>
				<span className="text-kumo-subtle">Version {revision}</span>
			</div>
			{pending && (
				<p role="status">
					Revising… The factory is rewriting this draft. The new version shows
					here when it is ready.
				</p>
			)}
			{open && (
				<div className="grid gap-2">
					<Textarea
						aria-label="What should change?"
						value={instruction}
						onChange={(event) => setInstruction(event.target.value)}
						rows={3}
					/>
					<Button
						className="w-fit"
						disabled={!instruction.trim() || mutate.isPending}
						onClick={() => mutate.mutate(undefined)}
					>
						Request changes
					</Button>
				</div>
			)}
			{previous && current && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="group/disclosure">
						What changed
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<p className="whitespace-pre-wrap break-words">
							{cardRevisionDiff(previous.body, current.body).map(
								([kind, text], index) =>
									kind > 0 ? (
										<ins
											key={index}
											className="rounded bg-kumo-tint px-1 font-medium no-underline"
										>
											{text}
										</ins>
									) : kind < 0 ? (
										<del key={index} className="px-1 text-kumo-subtle">
											{text}
										</del>
									) : (
										<span key={index}>{text}</span>
									),
							)}
						</p>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			<Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
				<CollapsibleDefaultTrigger className="group/disclosure">
					Version history
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					{bodies.some((body) => body.isFetching) && (
						<LoadingArea
							className="h-16"
							size="base"
							label="Loading versions"
						/>
					)}
					<div className="grid gap-4 pt-3">
						{versions.map((version) => (
							<article key={version.revision} className="grid gap-2">
								<p>Version {version.revision}</p>
								<p className="whitespace-pre-wrap break-words">
									{version.body}
								</p>
								{version.note && (
									<p className="text-kumo-subtle">{version.note}</p>
								)}
								{version.revision !== revision && (
									<Button
										variant="outline"
										className="w-fit"
										disabled={pending || mutate.isPending}
										onClick={() => mutate.mutate(version.revision)}
									>
										Restore version {version.revision}
									</Button>
								)}
							</article>
						))}
					</div>
					{history.hasNextPage && !history.isFetchNextPageError && (
						<Button
							variant="ghost"
							disabled={history.isFetchingNextPage}
							onClick={() => void history.fetchNextPage()}
						>
							{history.isFetchingNextPage
								? "Loading older versions…"
								: "Load older versions"}
						</Button>
					)}
				</CollapsibleDefaultContent>
			</Collapsible>
			{mutate.isError && (
				<div role="alert">
					<Text tone="error">
						{errorMessage(mutate.error, "Could not update the draft.")}
					</Text>
				</div>
			)}
			{history.isError && (
				<LoadError
					title="Could not load version history"
					error={history.error}
					onRetry={() =>
						history.isFetchNextPageError
							? history.fetchNextPage()
							: history.refetch()
					}
					retrying={history.isFetching}
				/>
			)}
			{failedBodies.length > 0 && (
				<LoadError
					title="Could not load all version contents"
					error={failedBodies[0]?.error}
					onRetry={() =>
						Promise.all(failedBodies.map((body) => body.refetch()))
					}
					retrying={bodies.some((body) => body.isFetching)}
				/>
			)}
		</section>
	);
}
