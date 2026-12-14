import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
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
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";

/**
 * Archives the skills ticked in the list in one step. Skills that something
 * still depends on (a schedule, factory, runner…) are named and left out.
 */
export function ArchiveSelectedSkills({
	selected,
	onDone,
}: {
	/** Selected skill ids with their titles. */
	selected: ReadonlyMap<string, string>;
	onDone: () => void;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const ids = [...selected.keys()];
	const details = useQueries({
		queries: ids.map((id) => ({
			...skillDetailQueryOptions(id),
			enabled: open,
		})),
	});
	const checking = details.some((detail) => detail.isPending);
	const failedCheck = details.some((detail) => detail.isError);
	const inUse = ids.filter((_, index) =>
		details[index]?.data?.usedBy?.some((user) => user.blocksArchive),
	);
	const archivable = ids.filter((id) => !inUse.includes(id));
	const archive = useMutation({
		mutationFn: () =>
			osApi.skills.archiveMany({ skills: archivable.map((id) => ({ id })) }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
		onSuccess: () => {
			setOpen(false);
			onDone();
		},
	});
	if (ids.length === 0) return null;
	return (
		<>
			<Button
				variant="destructive"
				onClick={() => {
					archive.reset();
					setOpen(true);
				}}
			>
				Archive {ids.length} selected
			</Button>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					if (!archive.isPending) setOpen(next);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							Archive {archivable.length}{" "}
							{archivable.length === 1 ? "skill" : "skills"}?
						</DialogTitle>
						<DialogDescription>
							Archived skills move to Show archived and can be restored later.
						</DialogDescription>
					</DialogHeader>
					{checking ? <Text role="body">Checking what uses them…</Text> : null}
					{failedCheck ? (
						<Text as="p" role="body" aria-live="polite">
							Couldn’t check every skill. Close this and try again.
						</Text>
					) : null}
					{!checking && !failedCheck ? (
						<>
							{archivable.length > 0 ? (
								<ul
									aria-label="Skills to archive"
									className="max-h-40 list-disc overflow-y-auto ps-5 type-tedix-body"
								>
									{archivable.map((id) => (
										<li key={id}>{selected.get(id)}</li>
									))}
								</ul>
							) : null}
							{inUse.length > 0 ? (
								<>
									<Text role="body">
										Still in use, so left out of this archive:
									</Text>
									<ul
										aria-label="Skills still in use"
										className="max-h-40 list-disc overflow-y-auto ps-5 type-tedix-body"
									>
										{inUse.map((id) => (
											<li key={id}>{selected.get(id)}</li>
										))}
									</ul>
								</>
							) : null}
						</>
					) : null}
					{archive.isError ? (
						<Text as="p" role="body" aria-live="polite">
							Couldn’t finish archiving:{" "}
							{errorMessage(archive.error, "The request failed")}. Skills
							archived before the error stay archived.
						</Text>
					) : null}
					<DialogFooter>
						<Button
							variant="outline"
							disabled={archive.isPending}
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button
							variant="destructive"
							disabled={
								archive.isPending ||
								checking ||
								failedCheck ||
								archivable.length === 0
							}
							onClick={() => archive.mutate()}
						>
							{archive.isPending
								? "Archiving…"
								: `Archive ${archivable.length}`}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
