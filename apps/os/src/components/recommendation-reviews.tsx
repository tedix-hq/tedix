import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { osQuery } from "@/lib/os-query-options";
import { workRefreshOptions } from "@/lib/work-refresh";
import { Badge } from "./kumo/badge";
import { Button } from "./kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "./kumo/collapsible";
import { Link } from "./kumo/link";
import { RecommendationReviewForm } from "./recommendation-review-form";
import { WorkReadFailure } from "./work-surface-primitives";

export function RecommendationReviews(props: {
	workspaceId: string;
	projectId?: string;
	viewerId: string;
}) {
	return (
		<Collapsible className="min-w-0 px-3">
			<CollapsibleDefaultTrigger>
				Recommendation reviews
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<RecommendationReviewPanel {...props} />
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function RecommendationReviewPanel({
	workspaceId,
	projectId,
	viewerId,
}: {
	workspaceId: string;
	projectId?: string;
	viewerId: string;
}) {
	const [compose, setCompose] = useState(false);
	const [sentId, setSentId] = useState<string>();
	const sent = useInfiniteQuery({
		...osQuery.workInteractions.listOutbox.infiniteOptions({
			input: (cursor: { at: string; id: string } | undefined) => ({
				projectId,
				kinds: ["question"],
				limit: 50,
				cursor,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}),
		...workRefreshOptions,
	});
	const rows =
		sent.data?.pages
			.flatMap((page) => page.data)
			.filter(
				({ request }) =>
					request.metadata.recommendationWorkspaceId === workspaceId,
			) ?? [];
	return (
		<section
			aria-label="Recommendation reviews"
			className="grid min-w-0 gap-3 pb-3"
		>
			<Button
				variant="outline"
				className="w-fit max-w-full whitespace-normal"
				aria-expanded={compose}
				onClick={() => setCompose(!compose)}
			>
				{compose ? "Close request form" : "Ask for a decision"}
			</Button>
			{compose && (
				<RecommendationReviewForm
					workspaceId={workspaceId}
					projectId={projectId}
					viewerId={viewerId}
					onSent={(id) => {
						setSentId(id);
						setCompose(false);
					}}
				/>
			)}
			{sentId && (
				<p role="status">
					Decision request sent.{" "}
					<Link href={`/work/interactions/${sentId}`}>Open request</Link>
				</p>
			)}
			<h3 className="font-semibold">Requests you sent</h3>
			{sent.isPending && <p role="status">Loading sent requests…</p>}
			{sent.isSuccess && !rows.length && !sent.hasNextPage && (
				<p>No recommendation reviews sent from this workspace.</p>
			)}
			<ul className="grid min-w-0 gap-2">
				{rows.map(({ request, effectiveState }) => (
					<li
						key={request.id}
						className="flex min-w-0 flex-wrap items-baseline gap-x-2"
					>
						<Link
							className="min-w-0 break-words"
							href={`/work/interactions/${request.id}`}
						>
							{request.subject}
						</Link>
						<Badge variant="secondary">
							{effectiveState === "resolved"
								? "Answered"
								: effectiveState === "open"
									? "Waiting for answer"
									: "Closed"}
						</Badge>
					</li>
				))}
			</ul>
			{sent.isError && (
				<WorkReadFailure
					title="Could not load sent requests"
					error={sent.error}
				/>
			)}
			{sent.hasNextPage && (
				<Button
					variant="outline"
					disabled={sent.isFetching}
					onClick={() => void sent.fetchNextPage()}
				>
					Load more requests
				</Button>
			)}
		</section>
	);
}
