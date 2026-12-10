import {
	ArchiveIcon,
	ArrowCounterClockwiseIcon,
	DotsThreeIcon,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Project } from "@tedix/api-contract/contracts/projects";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage, rowInUseDependents } from "@/lib/orpc-error";
import { sentenceCase } from "@/lib/format";

/**
 * Archive dialog for a project. If Work Items, a factory or other things still
 * point at the project, the server refuses and names them; the dialog lists
 * them and confirming sends their keys back as `acknowledgeDependents`.
 */
export function ArchiveProjectDialog({
	project,
	title,
	open,
	onOpenChange,
}: {
	project: Pick<Project, "id">;
	title: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const archive = useMutation({
		mutationFn: (acknowledgeDependents?: string[]) =>
			osApi.projects.archive({
				id: project.id,
				...(acknowledgeDependents ? { acknowledgeDependents } : {}),
			}),
		onSuccess: async () => {
			onOpenChange(false);
			toast.success(`Archived ${title}`);
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.projects() });
		},
	});
	const dependents = rowInUseDependents(archive.error);
	const inUse = dependents.length > 0;
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={(next) => {
				if (!next) archive.reset();
				onOpenChange(next);
			}}
			title={`Archive ${title}?`}
			description={
				inUse
					? `This project is still in use: ${dependents.map((d) => d.label).join("; ")}. Archiving it will stop these uses.`
					: "This moves the project to Archived. You can restore it later."
			}
			confirmLabel={inUse ? "Archive anyway" : "Archive"}
			pendingLabel="Archiving…"
			retryLabel="Try again"
			destructive
			isPending={archive.isPending}
			error={inUse ? undefined : archive.error}
			onConfirm={() =>
				archive.mutate(inUse ? dependents.map((d) => d.key) : undefined)
			}
		/>
	);
}

/** Archive for a live project, Restore for an archived one (owners and admins). */
export function ProjectRowMenu({
	project,
	title,
	canRestore,
}: {
	project: Pick<Project, "id" | "status">;
	title: string;
	canRestore: boolean;
}) {
	const queryClient = useQueryClient();
	const [archiving, setArchiving] = useState(false);
	const archived = project.status === "archived";
	const restore = useMutation({
		mutationFn: () => osApi.projects.restore({ id: project.id }),
		onError: (error) =>
			toast.error(`Could not restore ${title}`, {
				description: errorMessage(error),
			}),
		onSuccess: async (restored) => {
			toast.success(`Restored ${title} as ${sentenceCase(restored.status)}`);
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.projects() });
		},
	});
	if (archived && !canRestore)
		return <span className="hidden sm:block" aria-hidden="true" />;
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							aria-label={`Actions for ${title}`}
							className="shrink-0 sm:justify-self-end"
							size="icon-sm"
							variant="ghost"
						>
							<DotsThreeIcon size={16} weight="bold" />
						</Button>
					}
				/>
				<DropdownMenuContent align="end">
					{archived ? (
						<DropdownMenuItem
							disabled={restore.isPending}
							onClick={() => restore.mutate()}
						>
							<ArrowCounterClockwiseIcon size={14} /> Restore
						</DropdownMenuItem>
					) : (
						<DropdownMenuItem
							variant="danger"
							onClick={() => setArchiving(true)}
						>
							<ArchiveIcon size={14} /> Archive
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			{archived ? null : (
				<ArchiveProjectDialog
					project={project}
					title={title}
					open={archiving}
					onOpenChange={setArchiving}
				/>
			)}
		</>
	);
}
