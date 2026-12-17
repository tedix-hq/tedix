import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function ArchiveUnusedSkillDrafts({
	onArchived,
}: {
	onArchived: () => void;
}) {
	const role = useOsOperationalContext().data?.authority.role;
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const preview = useMutation({
		mutationFn: () =>
			osApi.skills.sweepDraftTtl({ review: { action: "preview" } }),
	});
	const archive = useMutation({
		mutationFn: (ids: string[]) =>
			osApi.skills.sweepDraftTtl({ review: { action: "archive", ids } }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
		onSuccess: () => onArchived(),
	});

	if (role !== "owner" && role !== "admin") return null;
	const entries = preview.data?.entries ?? [];
	return (
		<>
			<Button
				variant="outline"
				onClick={() => {
					archive.reset();
					setOpen(true);
					preview.mutate();
				}}
			>
				Review unused drafts
			</Button>
			<Dialog
				open={open}
				onOpenChange={(nextOpen) => {
					if (!archive.isPending && !preview.isPending) setOpen(nextOpen);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Archive unused drafts</DialogTitle>
						<DialogDescription>
							Review up to 50 drafts past their inactivity window. Drafts with
							recorded uses or active dependencies are skipped.
						</DialogDescription>
					</DialogHeader>
					{preview.isPending && (
						<div role="status" aria-label="Loading drafts">
							<ListSkeleton rows={3} rowClassName="h-8" />
						</div>
					)}
					{preview.isError && (
						<Text as="p" role="body" aria-live="polite">
							Couldn’t check for unused drafts.
						</Text>
					)}
					{archive.isError && (
						<Text as="p" role="body" aria-live="polite">
							Couldn’t confirm the archive. Review the remaining drafts before
							trying again.
						</Text>
					)}
					{archive.data ? (
						<Text as="p" role="body" aria-live="polite">
							Archived {archive.data.archived} of {entries.length} reviewed
							drafts. To find them, set Show to Including archived.
						</Text>
					) : (
						preview.isSuccess &&
						(entries.length ? (
							<ul className="max-h-56 list-disc overflow-y-auto ps-5 type-tedix-body">
								{entries.map((entry) => (
									<li key={entry.id}>{entry.title}</li>
								))}
							</ul>
						) : (
							<Text role="body">No unused drafts are ready to archive.</Text>
						))
					)}
					<DialogFooter>
						<Button
							variant="outline"
							disabled={archive.isPending || preview.isPending}
							onClick={() => setOpen(false)}
						>
							{archive.data ? "Done" : "Close"}
						</Button>
						{preview.isError || archive.isError || archive.data ? (
							<Button
								onClick={() => {
									archive.reset();
									preview.mutate();
								}}
							>
								Check again
							</Button>
						) : (
							entries.length > 0 && (
								<Button
									variant="destructive"
									disabled={archive.isPending}
									onClick={() =>
										archive.mutate(entries.map((entry) => entry.id))
									}
								>
									Archive {entries.length}{" "}
									{entries.length === 1 ? "draft" : "drafts"}
								</Button>
							)
						)}
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
