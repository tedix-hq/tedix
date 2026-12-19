import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Button } from "./kumo/button";
import { Label } from "./kumo/label";
import { Link } from "./kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";
import { Surface } from "./kumo/surface";
import { Text } from "./kumo/text";
import { WorkItemCommentComposer } from "./work-item-comment-composer";
import { WorkReadFailure } from "./work-surface-primitives";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workItemPagesQueryOptions } from "@/lib/query-options/work";
import { workRefreshOptions } from "@/lib/work-refresh";
import { plainFeedText } from "@tedix/api-contract/utils/activity-feed-text";
import { useState } from "react";

/** The last tasks you commented on stay one tap away above newer posts. */
export function YourDiscussions() {
	const profile = useQuery(userProfileQueryOptions());
	const comments = useQuery({
		...osQuery.workItems.listActivity.queryOptions({
			input: { eventTypes: ["comment"], limit: 150 },
		}),
		...workRefreshOptions,
		enabled: !!profile.data,
	});
	const seen = new Set<string>();
	const recent = (comments.data?.events ?? [])
		.filter(
			(event) =>
				event.authorType === "user" &&
				event.authorId === profile.data?.id &&
				!seen.has(event.workItemId) &&
				seen.add(event.workItemId),
		)
		.slice(0, 3);
	if (!recent.length) return null;
	return (
		<nav
			aria-label="Your discussions"
			className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 overflow-hidden"
		>
			<Text as="span" tone="secondary">
				Your discussions
			</Text>
			{recent.map((event) => (
				<Link
					key={event.workItemId}
					href={`/work/items/${event.workItemId}`}
					variant="record"
					className="block max-w-full min-w-0 truncate text-kumo-default"
				>
					{plainFeedText(event.workItemTitle) || event.workItemTitle}
				</Link>
			))}
		</nav>
	);
}

export function ShareUpdate({ onPosted }: { onPosted: () => void }) {
	const [itemId, setItemId] = useState("");
	const list = useInfiniteQuery(workItemPagesQueryOptions({}));
	const tasks = list.data?.pages.flatMap((page) => page.data) ?? [];
	return (
		<Surface
			render={<section aria-label="Share an update" />}
			className="grid gap-3 p-4"
		>
			{list.isError && (
				<WorkReadFailure
					title="Could not load tasks"
					error={list.error}
					onRetry={() => list.refetch()}
				/>
			)}
			{list.isSuccess && tasks.length === 0 ? (
				<Text as="p" tone="secondary">
					No tasks yet. Create a task to share an update.
				</Text>
			) : (
				<div className="grid gap-1">
					<Label htmlFor="work-home-post-task">Task</Label>
					<Select
						value={itemId}
						onValueChange={(value) => setItemId(value ?? "")}
					>
						<SelectTrigger
							id="work-home-post-task"
							aria-label="Task"
							className="min-w-0 w-full"
						>
							<SelectValue
								placeholder={
									list.isPending ? "Loading tasks…" : "Choose a task"
								}
							/>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="">
								{list.isPending ? "Loading tasks…" : "Choose a task"}
							</SelectItem>
							{tasks.map((task) => (
								<SelectItem key={task.id} value={task.id}>
									{task.title}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			)}
			{list.hasNextPage && (
				<Button
					variant="ghost"
					disabled={list.isFetchingNextPage}
					onClick={() => list.fetchNextPage()}
				>
					More tasks
				</Button>
			)}
			{itemId && (
				<WorkItemCommentComposer
					key={itemId}
					itemId={itemId}
					onPosted={onPosted}
				/>
			)}
		</Surface>
	);
}
