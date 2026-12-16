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
import { Skeleton } from "@/components/kumo/skeleton";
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
	const [open, setOpen] = useState(false);
	if (selected.size === 0) return null;
	return (
		<>
			<Button variant="destructive" size="sm" onClick={() => setOpen(true)}>
				Archive {selected.size} selected
			</Button>
			<ArchiveSkillsDialog
				selected={selected}
				open={open}
				onOpenChange={setOpen}
				onDone={onDone}
			/>
		</>
	);
}

/** The archive confirmation for one or more skills, opened by its caller. */
export function ArchiveSkillsDialog({
	selected,
	open,
	onOpenChange,
	onDone,
}: {
	/** Skill ids with their titles. */
	selected: ReadonlyMap<string, string>;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onDone?: () => void;
}) {
	const queryClient = useQueryClient();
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
	const retrying = details.some(
		(detail) => detail.isError && detail.isFetching,
	);
	const retryFailed = () => {
		for (const detail of details) {
			if (detail.isError) void detail.refetch();
		}
	};
	const checked = !checking && !failedCheck;
	const archive = useMutation({
		mutationFn: () =>
			osApi.skills.archiveMany({ skills: archivable.map((id) => ({ id })) }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
		onSuccess: () => {
			onOpenChange(false);
			onDone?.();
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (archive.isPending) return;
				if (!next) archive.reset();
				onOpenChange(next);
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{checked
							? `Archive ${archivable.length} ${archivable.length === 1 ? "skill" : "skills"}?`
							: "Archive skills?"}
					</DialogTitle>
					<DialogDescription>
						Archived skills can be restored later. To see them, set Show to
						Including archived.
					</DialogDescription>
				</DialogHeader>
				{checking ? (
					<div
						role="status"
						aria-label="Checking what uses the selected skills"
						className="flex flex-col gap-2"
					>
						{ids.slice(0, 4).map((id) => (
							<Skeleton key={id} className="h-5 w-3/4" />
						))}
					</div>
				) : null}
				{failedCheck && !checking ? (
					<div className="flex flex-col items-start gap-2">
						<Text as="p" role="body" aria-live="polite">
							Couldn’t check every skill.
						</Text>
						<Button
							variant="outline"
							size="sm"
							disabled={retrying}
							onClick={retryFailed}
						>
							Try again
						</Button>
					</div>
				) : null}
				{checked ? (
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
						{errorMessage(archive.error, "The request failed")}. Skills archived
						before the error stay archived.
					</Text>
				) : null}
				<DialogFooter>
					<Button
						variant="outline"
						disabled={archive.isPending}
						onClick={() => onOpenChange(false)}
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
							: checked
								? `Archive ${archivable.length}`
								: "Archive"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
