import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { SearchInput } from "@/components/kumo/search-input";
import { Radio } from "@/components/kumo/radio";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";
import { LoadingArea } from "@/components/loading-area";

/**
 * Pick the workspace a file moves to. The list is the active workspaces the
 * person can open; the server checks each move.
 */
type MoveFile = { outputId: string; title: string };

export function MoveOutputDialog({
	files,
	workspaceId,
	excludeWorkspaceIds,
	onClose,
	onMoved,
}: {
	files: readonly MoveFile[];
	/** Where the file is now; left out of the choices. */
	workspaceId: string | null;
	/** Other source workspaces to leave out when moving a mixed selection. */
	excludeWorkspaceIds?: readonly string[];
	onClose: () => void;
	onMoved?: (files: MoveFile[], target: { id: string; name: string }) => void;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(true);
	const [search, setSearch] = useState("");
	const [target, setTarget] = useState<{ id: string; name: string } | null>(
		null,
	);
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(search.trim() || undefined),
		placeholderData: keepPreviousData,
	});
	const choices = (workspaces.data?.items ?? []).filter(
		(workspace) =>
			workspace.id !== workspaceId &&
			!excludeWorkspaceIds?.includes(workspace.id),
	);
	const single = files.length === 1 ? files[0] : undefined;
	const subject = single ? `“${single.title}”` : `${files.length} files`;
	const move = useMutation({
		mutationFn: async (to: { id: string; name: string }) => {
			const results = await Promise.allSettled(
				files.map(({ outputId }) =>
					osApi.osWorkspaces.outputs.move({ outputId, workspaceId: to.id }),
				),
			);
			const moved = files.filter(
				(_, index) => results[index]?.status === "fulfilled",
			);
			const refusal = results.find((result) => result.status === "rejected");
			if (refusal && !moved.length) throw refusal.reason;
			return { moved, refusal };
		},
		onSuccess: async ({ moved, refusal }, to) => {
			if (refusal) {
				toast.error(
					`Moved ${moved.length} of ${files.length} files to ${to.name}`,
					{
						description: fileActionRefusal(
							refusal.reason,
							"move the selected files",
						),
					},
				);
			} else {
				toast.message(`Moved ${subject} to ${to.name}`);
			}
			if (!moved.length) return;
			setOpen(false);
			onMoved?.(moved, to);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
			]);
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !move.isPending && setOpen(false)}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent size="sm" showCloseButton={!move.isPending}>
				<DialogHeader>
					<DialogTitle>Move to workspace</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{single?.title ?? subject}
					</DialogDescription>
				</DialogHeader>
				<SearchInput
					aria-label="Search workspaces"
					placeholder="Search workspaces"
					value={search}
					readOnly={move.isPending}
					onChange={(event) => setSearch(event.target.value)}
				/>
				{workspaces.isPending ? (
					<LoadingArea className="h-24" label="Loading workspaces" />
				) : workspaces.isError ? (
					<LoadError
						title="Workspaces are unavailable"
						help={fileActionRefusal(workspaces.error, "list your workspaces")}
						onRetry={() => workspaces.refetch()}
						retrying={workspaces.isFetching}
					/>
				) : choices.length === 0 ? (
					<Text as="p" role="body" tone="secondary">
						{search.trim()
							? "No workspaces match. Try another name."
							: "No other workspace is available. Create or join one before moving this file."}
					</Text>
				) : (
					<Radio.Group
						legend="Destination workspace"
						className="min-w-0 [&_[data-kumo-part=items]]:max-h-64 [&_[data-kumo-part=items]]:overflow-y-auto"
						value={target?.id ?? ""}
						onValueChange={(id) => {
							const workspace = choices.find((choice) => choice.id === id);
							if (workspace) {
								setTarget({ id: workspace.id, name: workspace.name });
								move.reset();
							}
						}}
						disabled={move.isPending}
					>
						{choices.map((workspace) => (
							<Radio.Item
								key={workspace.id}
								value={workspace.id}
								label={<span className="wrap-anywhere">{workspace.name}</span>}
							/>
						))}
					</Radio.Group>
				)}
				{move.isError && (
					<Alert variant="destructive">
						<AlertDescription>
							{fileActionRefusal(
								move.error,
								single ? "move this file" : "move the selected files",
							)}
						</AlertDescription>
					</Alert>
				)}
				<div className="grid gap-1">
					<Text
						as="p"
						role="label"
						className="wrap-anywhere"
						aria-live="polite"
					>
						{target
							? `Destination: ${target.name}`
							: "Choose a destination workspace."}
					</Text>
					<Text as="p" role="caption" tone="secondary">
						Versions and share links stay. Workspace access may change.
					</Text>
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						disabled={move.isPending}
						onClick={() => setOpen(false)}
					>
						Cancel
					</Button>
					<Button
						loading={move.isPending}
						disabled={!target || move.isPending}
						onClick={() => target && move.mutate(target)}
					>
						{move.isPending ? "Moving…" : "Move"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
