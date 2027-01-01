import { useGadgetResult } from "./use-gadget-timing";
import { lazy, Suspense, useEffect, useState, type CSSProperties } from "react";
import { z } from "zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { WorkspaceFileReferenceSchema } from "@tedix/api-contract/schemas/workspace-files";
import { singleOutputResult } from "@tedix/api-contract/schemas/os-output-bulk";
import { toast } from "@/components/kumo/toast";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { AppLoading } from "@/components/app-loading";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";

export const docFileLayout = z.strictObject({
	top: z.number().int().min(0).max(160),
	hidden: z.boolean(),
	slots: z
		.array(
			z.strictObject({
				id: z.number().int().positive(),
				resourceId: WorkspaceFileReferenceSchema.shape.resourceId,
				x: z.number().int().min(0).max(8_000),
				y: z.number().int().min(-400).max(8_000),
				width: z.number().int().min(1).max(1_200),
				height: z.number().int().min(1).max(400),
			}),
		)
		.max(24),
});
const FileOutputView = lazy(async () => ({
	default: (await import("./file-output-view")).FileOutputView,
}));

export function RuntimeFilePreview(props: {
	workspaceId: string;
	resourceId: string;
	embedded?: boolean;
}) {
	return (
		<Suspense fallback={<AppLoading />}>
			<FileOutputView {...props} />
		</Suspense>
	);
}

/** A file editor names its slot after its file: `doc_<file id without dashes>`. */
export function outputIdFromEditorSlot(
	slot: string | undefined,
): string | undefined {
	const hex = slot?.match(/^(?:doc|sheet|slides)_([0-9a-f]{32})$/)?.[1];
	return hex
		? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
		: undefined;
}

/**
 * The editor cannot reach its file. When the file was archived, say so and
 * let someone who can build restore it; the workspace brings the file's
 * binding back shortly after, and the editor opens it when it becomes available.
 */
export function EditorFileUnavailable({
	workspaceId,
	slot,
	canRestore,
	onRetry,
}: {
	workspaceId: string;
	/** Set only when the editor's file binding is missing. */
	slot: string | undefined;
	canRestore: boolean;
	onRetry: () => void;
}) {
	const queryClient = useQueryClient();
	useGadgetResult("unavailable");
	const outputId = outputIdFromEditorSlot(slot);
	const file = useQuery({
		...outputDetailQueryOptions(outputId ?? ""),
		enabled: Boolean(outputId),
		retry: false,
	});
	const restore = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.outputs.restore({ outputId: outputId ?? "" }),
		onError: (error) =>
			toast.error("Could not restore file", {
				description: fileActionRefusal(error, "restore this file"),
			}),
		onSuccess: (result) => {
			const { output } = singleOutputResult(result);
			toast.success(`Restored ${output.title}`);
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.resources() });
			if (outputId)
				void queryClient.invalidateQueries({
					queryKey: outputDetailQueryOptions(outputId).queryKey,
				});
		},
	});
	// The binding returns once the workspace index sees the restored file.
	const [restoreTimedOut, setRestoreTimedOut] = useState(false);
	useEffect(() => {
		if (!restore.isSuccess) return;
		const timeout = setTimeout(() => setRestoreTimedOut(true), 30_000);
		return () => clearTimeout(timeout);
	}, [restore.isSuccess]);
	const waitingForBinding = restore.isSuccess && !restoreTimedOut;
	useQuery({
		...workspaceResourcesQueryOptions(workspaceId),
		enabled: waitingForBinding,
		refetchInterval: waitingForBinding ? 2_000 : false,
	});
	if (waitingForBinding)
		return <AppLoading className="h-80" label="Opening the restored file" />;
	if (!restore.isSuccess && outputId && file.isPending)
		return <AppLoading className="h-80" label="Checking the file" />;
	if (!restore.isSuccess && file.data?.output.status === "archived")
		return (
			<Alert variant="warning">
				<AlertTitle>This file is archived</AlertTitle>
				<AlertDescription>
					{canRestore
						? `“${file.data.output.title}” was archived. Restore it to open it here again.`
						: `“${file.data.output.title}” was archived. Ask someone who can build in this workspace to restore it.`}
				</AlertDescription>
				{canRestore ? (
					<Button
						size="sm"
						variant="secondary"
						loading={restore.isPending}
						onClick={() => restore.mutate()}
					>
						Restore file
					</Button>
				) : null}
			</Alert>
		);
	return (
		<Alert variant="warning">
			<AlertTitle>
				{restore.isSuccess ? "File restored" : "File unavailable"}
			</AlertTitle>
			<AlertDescription>
				{restore.isSuccess
					? "The file was restored, but the editor couldn't open it yet."
					: "This app could not open its file. The file may have been removed, or your access to it may have changed."}
			</AlertDescription>
			<Button size="sm" variant="secondary" onClick={onRetry}>
				Try again
			</Button>
		</Alert>
	);
}

export function EditorFileOverlay({
	workspaceId,
	fileLayout,
}: {
	workspaceId: string;
	fileLayout: z.infer<typeof docFileLayout>;
}) {
	return (
		<div
			className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
			style={{
				clipPath: `inset(${fileLayout.top}px 0 0)`,
				visibility: fileLayout.hidden ? "hidden" : undefined,
			}}
		>
			{fileLayout.slots.map((slot) => (
				<div
					key={slot.id}
					className="pointer-events-auto absolute grid content-center-safe overflow-auto rounded-lg bg-kumo-base p-3 max-sm:p-2 max-sm:[&_figure]:gap-2 [&_img]:max-h-(--embed-photo-height) [&_video]:max-h-(--embed-media-height) [&_iframe]:max-h-(--embed-media-height)"
					style={
						{
							left: slot.x,
							top: slot.y,
							width: slot.width,
							height: slot.height,
							"--embed-media-height": `${Math.max(64, slot.height - 76)}px`,
							// Leave room for both the zoom control and the file caption.
							"--embed-photo-height": `${Math.max(64, slot.height - 116)}px`,
						} as CSSProperties
					}
				>
					<RuntimeFilePreview
						workspaceId={workspaceId}
						resourceId={slot.resourceId}
						embedded
					/>
				</div>
			))}
		</div>
	);
}

export function EditorFilePicker({
	workspaceId,
	resources,
	open,
	onPick,
}: {
	workspaceId: string;
	resources: readonly OsWorkspaceResource[] | undefined;
	open: boolean;
	onPick: (file: { resourceId: string; name: string } | null) => void;
}) {
	const pickableFiles = resources?.filter(
		(resource) =>
			resource.workspaceId === workspaceId &&
			resource.providerId === "tedix" &&
			resource.resourceType === "file" &&
			resource.status === "active",
	);
	return (
		<Dialog
			open={open}
			onOpenChange={(open) => {
				if (!open) onPick(null);
			}}
		>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>Insert workspace file</DialogTitle>
				</DialogHeader>
				{pickableFiles === undefined ? (
					<div
						role="status"
						aria-busy="true"
						aria-label="Loading workspace files"
					>
						<ListSkeleton rowClassName="h-9" />
					</div>
				) : pickableFiles.length ? (
					<ul className="m-0 grid list-none gap-1 p-0">
						{pickableFiles.map((resource) => (
							<li key={resource.id}>
								<Button
									variant="ghost"
									className="w-full justify-start"
									onClick={() =>
										onPick({
											resourceId: resource.providerResourceId,
											name: resource.name.slice(0, 200),
										})
									}
								>
									<span className="truncate">{resource.name}</span>
								</Button>
							</li>
						))}
					</ul>
				) : (
					<p className="type-tedix-body text-kumo-subtle">
						There are no uploaded files in this workspace.
					</p>
				)}
			</DialogContent>
		</Dialog>
	);
}
