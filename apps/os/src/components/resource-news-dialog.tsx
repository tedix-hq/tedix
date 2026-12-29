import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	ResourceNewsChoice,
	ResourceNewsTarget,
} from "@tedix/api-contract/schemas/workspace-unread";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";

export function ResourceNewsDialog({
	target,
	open,
	onOpenChange,
}: {
	target: ResourceNewsTarget;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const task = target.type === "task";
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>{task ? "Task updates" : "File updates"}</DialogTitle>
					<DialogDescription>
						{task
							? "Mentions and review requests still reach you, whatever you choose."
							: "Following a file brings its changes to Inbox even when its workspace is muted."}
					</DialogDescription>
				</DialogHeader>
				<ResourceNewsChoices target={target} open={open} />
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						Done
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ResourceNewsChoices({
	target,
	open,
}: {
	target: ResourceNewsTarget;
	open: boolean;
}) {
	const client = useQueryClient();
	const options = osQuery.workspaceUnread.resourceNews.queryOptions({
		input: target,
	});
	const settings = useQuery({
		...options,
		enabled: open,
		meta: open ? LIVE_QUERY_META : undefined,
	});
	const save = useMutation({
		...osQuery.workspaceUnread.setResourceNews.mutationOptions(),
		onSuccess: (result) => {
			client.setQueryData(options.queryKey, result);
			void client.invalidateQueries({
				queryKey: osQuery.workspaceUnread.key(),
			});
		},
		onError: () => toast.error("Could not change update settings."),
	});
	const task = target.type === "task";
	const choices: { choice: ResourceNewsChoice; label: string }[] = [
		{ choice: "follow", label: `Follow ${target.type}` },
		{ choice: "mute", label: `Mute ${target.type}` },
		...(!task
			? [{ choice: "default" as const, label: "Use workspace setting" }]
			: []),
	];
	if (!settings.data)
		return settings.isError ? (
			<LoadError
				title="Update settings could not be loaded."
				onRetry={() => settings.refetch()}
			/>
		) : (
			<Text as="p" role="body" aria-live="polite">
				Loading update settings…
			</Text>
		);
	return (
		<>
			<Text as="p" role="body" aria-live="polite">
				{settings.data.getsUpdates
					? task
						? "While you’re away, new comments, completion and cancellation appear in Inbox."
						: "While you’re away, new changes to this file appear in Inbox."
					: `While you’re away, this ${target.type} won’t add updates to Inbox.`}
			</Text>
			<div className="grid gap-1" role="group" aria-label="Updates">
				{choices.map(({ choice, label }) => {
					const selected = settings.data?.choice === choice;
					return (
						<Button
							key={choice}
							aria-pressed={selected}
							variant={selected ? "secondary" : "outline"}
							disabled={save.isPending || selected}
							onClick={() => save.mutate({ target, choice })}
						>
							{label}
						</Button>
					);
				})}
			</div>
		</>
	);
}
