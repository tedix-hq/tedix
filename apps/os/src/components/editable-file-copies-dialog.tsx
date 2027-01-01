import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";

type CopySelection = Parameters<
	typeof osApi.osWorkspaces.outputs.previewEditableCopies
>[0];

export function EditableFileCopiesDialog({
	selection,
	onClose,
}: {
	selection: CopySelection;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const copies = useMutation(
		osQuery.osWorkspaces.outputs.makeEditableCopies.mutationOptions({
			onSettled: () => refreshWorkspaceItems(queryClient),
		}),
	);
	const preview = useQuery({
		...osQuery.osWorkspaces.outputs.previewEditableCopies.queryOptions({
			input: selection,
		}),
		enabled: !copies.variables,
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		retry: false,
	});
	const undo = useMutation(
		osQuery.osWorkspaces.outputs.undoEditableCopies.mutationOptions({
			onSettled: () => refreshWorkspaceItems(queryClient),
		}),
	);
	const reviewed =
		preview.data?.files.flatMap((file) =>
			"revisionId" in file
				? [{ outputId: file.outputId, revisionId: file.revisionId }]
				: [],
		) ?? [];
	const made =
		copies.data?.files.flatMap((file) =>
			"copyId" in file ? [file.outputId] : [],
		) ?? [];
	const undone = new Set(
		undo.data?.files.flatMap((file) =>
			"copyId" in file ? [file.outputId] : [],
		),
	);
	const remaining = made.filter((id) => !undone.has(id));
	const busy = copies.isPending || undo.isPending;
	const problem = undo.error ?? copies.error ?? preview.error;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy && !copies.isError) onClose();
			}}
		>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>Make editable copies</DialogTitle>
					<DialogDescription>
						{copies.data
							? `${made.length} saved · ${copies.data.files.length - made.length} failed${undone.size ? ` · ${undone.size} undone` : ""}`
							: "Review what changes in each copy. The uploads stay as they are."}
					</DialogDescription>
				</DialogHeader>
				{problem && (
					<Text as="p" role="body" tone="error" aria-live="polite">
						{errorMessage(problem, "The file operation could not finish.")}
					</Text>
				)}
				{preview.isFetching && <p role="status">Checking files…</p>}
				{copies.isPending && <p role="status">Making copies…</p>}
				{undo.isPending && <p role="status">Undoing copies…</p>}
				{!preview.isFetching && preview.data && !preview.data.files.length && (
					<p>This folder has no files to copy.</p>
				)}
				{!preview.isFetching && preview.data && (
					<ul className="m-0 grid list-none gap-3 p-0">
						{preview.data.files.map((file) => {
							const result = copies.data?.files.find(
								({ outputId }) => outputId === file.outputId,
							);
							const reversal = undo.data?.files.find(
								({ outputId }) => outputId === file.outputId,
							);
							const failure = [reversal, result, file].find(
								(row) => row && "error" in row,
							);
							return (
								<li
									className="min-w-0 rounded-md border border-kumo-line p-3 wrap-anywhere"
									key={file.outputId}
								>
									<Text as="p" role="label" weight="semibold">
										{file.title}
									</Text>
									{failure && "error" in failure ? (
										<Text as="p" role="body" tone="error">
											{failure.error}
										</Text>
									) : result && "copyId" in result ? (
										<Text as="p" role="body">
											{undone.has(file.outputId) ? "Copy undone" : "Copy saved"}
										</Text>
									) : "changes" in file ? (
										<>
											{file.folderPath && (
												<Text as="p" role="caption" tone="secondary">
													{file.folderPath}
												</Text>
											)}
											<ul className="m-0 list-disc pl-5">
												{(file.changes.length
													? file.changes
													: ["No changes detected."]
												).map((line) => (
													<li key={line}>{line}</li>
												))}
											</ul>
											{file.notes.map((note) => (
												<Text key={note} as="p" role="caption" tone="secondary">
													{note}
												</Text>
											))}
										</>
									) : null}
								</li>
							);
						})}
					</ul>
				)}
				<DialogFooter>
					<Button variant="secondary" disabled={busy} onClick={onClose}>
						{copies.data || !reviewed.length ? "Close" : "Cancel"}
					</Button>
					{preview.isError && (
						<Button onClick={() => void preview.refetch()}>Check again</Button>
					)}
					{!copies.data && preview.data && (
						<Button
							disabled={busy || preview.isFetching || !reviewed.length}
							onClick={() =>
								copies.mutate({
									workspaceId: selection.workspaceId,
									batchId: preview.data.batchId,
									files: reviewed,
								})
							}
						>
							{copies.isError
								? "Retry copies"
								: `Make ${reviewed.length} editable ${reviewed.length === 1 ? "copy" : "copies"}`}
						</Button>
					)}
					{copies.data && remaining.length > 0 && (
						<Button
							disabled={busy}
							onClick={() =>
								undo.mutate({
									workspaceId: selection.workspaceId,
									batchId: copies.data.batchId,
									outputIds: made,
								})
							}
						>
							Undo copies
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
