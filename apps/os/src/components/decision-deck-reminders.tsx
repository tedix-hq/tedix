import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/kumo/alert-dialog";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { relativeTime } from "@/lib/time";
import { decisionText } from "@/shared/os-copy-decisions";
import type { openCommitmentReminders } from "@/lib/commitment-reminders";

type Reminder = ReturnType<typeof openCommitmentReminders>[number];

/**
 * Automatic "Follow up" reminders sit in one collapsed row above the decision
 * card, newest first. They never count as decisions; the person can open the
 * Work behind each one for more context.
 */
export function DeckReminders({
	reminders,
	now,
}: {
	reminders: readonly Reminder[];
	now: Date;
}) {
	const client = useQueryClient();
	const close = useMutation({
		mutationFn: async (requestIds: string[]) => {
			for (let start = 0; start < requestIds.length; start += 200) {
				await osApi.workInteractions.dismissReminders({
					requestIds: requestIds.slice(start, start + 200),
				});
			}
		},
		onSettled: () =>
			client.invalidateQueries({ queryKey: osQuery.workInteractions.key() }),
		onError: (error) =>
			toast.error(
				errorMessage(error, decisionText("Could not close all reminders.")),
			),
	});
	const count = reminders.length;
	const action = decisionText("Close all reminders");
	return (
		<AlertDialog>
			{count > 0 && (
				<Collapsible data-deck-reminders>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<CollapsibleDefaultTrigger>
							<span className="inline-flex items-center gap-2">
								{decisionText("Reminders")}
								<Badge variant="secondary">{count}</Badge>
							</span>
						</CollapsibleDefaultTrigger>
						<AlertDialogTrigger
							render={
								<Button variant="ghost" size="sm" loading={close.isPending} />
							}
						>
							{action}
						</AlertDialogTrigger>
					</div>
					<CollapsibleDefaultContent>
						<Text role="caption" tone="secondary">
							{decisionText(
								"Automatic follow-ups for idle or overdue Work. They close by themselves when the Work moves on.",
							)}
						</Text>
						<ul className="grid gap-1" aria-label={decisionText("Reminders")}>
							{reminders.map((row) => (
								<li
									key={row.request.id}
									className="flex min-w-0 items-baseline justify-between gap-2"
								>
									<Link
										variant="record"
										className="truncate"
										href={
											row.workItem
												? `/work/items/${row.workItem.id}`
												: `/work/interactions/${row.request.id}`
										}
									>
										{row.workItem?.title ?? row.request.subject}
									</Link>
									<Text as="span" role="caption" tone="secondary">
										{relativeTime(row.request.requestedAt, now)}
									</Text>
								</li>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			<AlertDialogContent size="sm">
				<AlertDialogHeader>
					<AlertDialogTitle>
						{decisionText("Close all reminders?")}
					</AlertDialogTitle>
					<AlertDialogDescription>
						{decisionText(
							count === 1
								? "Close 1 automatic reminder in this Inbox."
								: "Close {count} automatic reminders in this Inbox.",
						).replace("{count}", String(count))}
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel>{decisionText("Cancel")}</AlertDialogCancel>
					<AlertDialogAction
						disabled={!count || close.isPending}
						onClick={() =>
							close.mutate(reminders.map(({ request }) => request.id))
						}
					>
						{action}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
