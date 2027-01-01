import { useMutation, useQuery } from "@tanstack/react-query";
import type {
	FolderChange,
	FolderChangePreview,
} from "@tedix/api-contract/schemas/local-folder";
import { useState, lazy, Suspense } from "react";
import { Button } from "@/components/kumo/button";
import { LoadingArea } from "@/components/loading-area";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { formatCount } from "@/lib/format";
import { isLocalWorkersAi } from "@/lib/local-inference";
import { errorMessage } from "@/lib/orpc-error";
import { keepUndone } from "@/lib/workspace-reply-changes";
import { computer } from "@/lib/this-computer";

const ChangedLines = lazy(async () => ({
	default: (await import("@/components/canvas-proposal-diff")).ChangedLines,
}));

/** One line under the message box of "Tedix on this Mac": what a chat can reach. */
export function LocalFolderNote({
	workspaceId,
	modelId,
}: {
	workspaceId: string;
	modelId: string | undefined;
}) {
	const { data } = useQuery(
		osQuery.osWorkspaces.workspaces.localFolder.queryOptions({
			input: { workspaceId },
			staleTime: 5 * 60_000,
		}),
	);
	if (modelId && data?.chatOnly.includes(modelId))
		return (
			<Text role="caption" tone="secondary" data-local-folder>
				This model can only chat. It cannot read files, set reminders or do
				tasks, even if it says so. To do more, choose another model in Chat
				settings.
			</Text>
		);
	if (!data?.folder) return null;
	return (
		<Text role="caption" tone="secondary" data-local-folder>
			{`Chats here can read and change files in “${data.folder}” on this ${computer}.`}
			{isLocalWorkersAi()
				? " What they read is sent to Cloudflare, which runs the model."
				: null}
		</Text>
	);
}

/** The lines a chat changes in a file of the folder, before and after. */
export function FolderChangeLines({ change }: { change: FolderChangePreview }) {
	return (
		<div className="grid min-w-0 gap-1">
			<Suspense fallback={<LoadingArea label="Loading the changes" />}>
				<ChangedLines
					before={change.created ? null : change.before}
					after={change.after}
					firstLine={change.line}
				/>
			</Suspense>
			{change.left > 0 ? (
				<Text role="caption" tone="warning">
					This change is long: {formatCount(change.left)} more characters are
					not shown.
				</Text>
			) : null}
		</div>
	);
}

/** After the change: look at the file, or put back what was there. */
export function FolderChangeActions({
	workspaceId,
	approvalId,
	change,
	undone: saved,
}: {
	workspaceId: string;
	approvalId: string;
	change: FolderChange;
	/** The chat already keeps this change as undone. */
	undone?: boolean;
}) {
	const [undoneHere, setUndone] = useState(false);
	const undone = saved || undoneHere;
	const act = useMutation({
		mutationFn: (action: "open" | "show" | "undo") =>
			osApi.osWorkspaces.workspaces.useLocalFolder(
				action === "undo"
					? { workspaceId, action, changeId: change.changeId }
					: { workspaceId, action, path: change.path },
			),
		onSuccess: (_, action) => {
			if (action !== "undo") return;
			setUndone(true);
			void keepUndone(workspaceId, [approvalId]);
		},
	});
	const button = (action: "open" | "show" | "undo", label: string) => (
		<Button
			disabled={act.isPending}
			onClick={() => act.mutate(action)}
			size="sm"
			variant="outline"
		>
			{label}
		</Button>
	);
	return (
		<>
			{undone ? (
				<Text as="span" role="caption" tone="secondary" aria-live="polite">
					{change.created
						? "Undone: the new file was removed."
						: "Undone: the file is as it was."}
				</Text>
			) : (
				<>
					{act.error ? (
						<Text as="span" role="caption" tone="error" aria-live="polite">
							{errorMessage(act.error, "This did not work. Try again.")}
						</Text>
					) : null}
					{button("undo", "Undo")}
					{button(
						"show",
						computer === "Mac" ? "Show in Finder" : "Show folder",
					)}
					{button("open", "Open")}
				</>
			)}
		</>
	);
}
