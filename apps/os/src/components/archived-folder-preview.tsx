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
import { READ_ONLY_OUTPUT_VIEW } from "@/lib/output-navigation";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { z } from "zod";
import type { ArchivedFolderPreviewSchema } from "@tedix/api-contract/schemas/os-output-bulk";

type PreviewFile = z.infer<typeof ArchivedFolderPreviewSchema>["files"][number];

export type ArchivedFolder = {
	id: string;
	path: string;
	workspaceId: string;
	workspaceName: string;
};

export function ArchivedFolderPreview({
	folder,
	open,
	onClose,
	canRestore,
	busy,
}: {
	folder: ArchivedFolder | null;
	open: boolean;
	onClose: () => void;
	canRestore: boolean;
	busy: boolean;
}) {
	const client = useQueryClient();
	const preview = useQuery({
		...osQuery.osWorkspaces.outputs.previewArchivedFolder.queryOptions({
			input: {
				workspaceId: folder?.workspaceId ?? "",
				archiveId: folder?.id ?? "",
			},
		}),
		enabled: open && Boolean(folder),
		retry: false,
	});
	const restore = useMutation({
		mutationKey:
			osQuery.osWorkspaces.outputs.restore.mutationOptions().mutationKey,
		mutationFn: (files: PreviewFile[]) =>
			osApi.osWorkspaces.outputs.restore({
				folder: {
					workspaceId: folder!.workspaceId,
					archiveId: folder!.id,
					files: files.map(({ id, revisionId, updatedAt }) => ({
						id,
						revisionId,
						updatedAt,
					})),
				},
			}),
		onSuccess: async (result, restoredFiles) => {
			if ("applied" in result && !result.refused.length) {
				toast.success(
					result.applied.length === 1
						? germanCopy("Restored 1 file", "1 Datei wiederhergestellt")
						: germanCopy(
								`Restored ${result.applied.length} files`,
								`${result.applied.length} Dateien wiederhergestellt`,
							),
				);
				if (restoredFiles.length === preview.data?.files.length) onClose();
			}
			await refreshWorkspaceItems(client);
		},
		onError: () => refreshWorkspaceItems(client),
	});
	const files = preview.data?.files ?? [];
	const result = restore.data;
	const refused = result && "refused" in result ? result.refused : [];
	const restored = result && "applied" in result ? result.applied.length : 0;
	const reviewed = new Map(restore.variables?.map((file) => [file.id, file]));
	const close = () => {
		if (restore.isPending) return;
		onClose();
	};
	const disabled =
		busy || restore.isPending || preview.isFetching || preview.isError;
	return (
		<Dialog
			open={open}
			onOpenChange={(visible) => !visible && close()}
			onOpenChangeComplete={(visible) => !visible && restore.reset()}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle className="wrap-anywhere">{folder?.path}</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{folder?.workspaceName}
						{" · "}
						{germanCopy("Archived folder", "Archivierter Ordner")}
					</DialogDescription>
				</DialogHeader>
				{refused.length > 0 && (
					<section
						role="status"
						className="min-w-0 rounded-lg border border-kumo-hairline p-3"
					>
						<Text role="label">
							{germanCopy(
								`${restored} restored · ${refused.length} not restored`,
								`${restored} wiederhergestellt · ${refused.length} nicht wiederhergestellt`,
							)}
						</Text>
						<ul className="mt-2 grid gap-2">
							{refused.map(({ outputId, message }) => {
								const file = reviewed.get(outputId);
								return (
									<li
										key={outputId}
										className="type-tedix-caption wrap-anywhere"
									>
										<strong>{file?.title}</strong>
										{file?.folderPath && ` (${file.folderPath})`}: {message}
									</li>
								);
							})}
						</ul>
					</section>
				)}
				{restore.isError && (
					<LoadError
						title={germanCopy(
							"Restore could not be confirmed",
							"Wiederherstellung konnte nicht bestätigt werden",
						)}
						error={restore.error}
					/>
				)}
				{preview.isPending && !result && (
					<Text role="body">
						{germanCopy("Loading files…", "Dateien werden geladen …")}
					</Text>
				)}
				{preview.isError && (
					<LoadError
						title={germanCopy(
							"No folder files could be loaded",
							"Ordnerdateien konnten nicht geladen werden",
						)}
						error={preview.error}
						onRetry={() => preview.refetch()}
						retrying={preview.isFetching}
					/>
				)}
				{!preview.isError && files.length > 0 && (
					<>
						<Text role="caption" tone="secondary">
							{germanCopy(
								"Only files you can access that are still in this archive are shown. Files that stayed active are unaffected. Restored files return to their listed paths; existing share links that haven’t been revoked may work again.",
								"Du siehst nur Dateien in diesem Archiv, auf die du zugreifen kannst. Aktive Dateien bleiben unverändert. Wiederhergestellte Dateien kehren zu den angegebenen Pfaden zurück. Nicht widerrufene Freigabelinks können wieder funktionieren.",
							)}
						</Text>
						<ul className="divide-y divide-kumo-hairline border-y border-kumo-hairline">
							{files.map((file) => (
								<li
									key={file.id}
									className="flex items-start justify-between gap-2 py-2"
								>
									<div className="min-w-0 wrap-anywhere">
										<Link
											className="type-tedix-control text-kumo-link hover:underline"
											to="/outputs/$outputId"
											params={{ outputId: file.id }}
											search={{ view: READ_ONLY_OUTPUT_VIEW }}
										>
											{file.title}
										</Link>
										<Text role="caption" tone="secondary">
											{file.folderPath}
										</Text>
									</div>
									{canRestore && (
										<Button
											aria-label={germanCopy(
												`Restore ${file.title}`,
												`${file.title} wiederherstellen`,
											)}
											variant="ghost"
											size="sm"
											disabled={disabled}
											onClick={() => restore.mutate([file])}
										>
											{germanCopy("Restore file", "Datei wiederherstellen")}
										</Button>
									)}
								</li>
							))}
						</ul>
					</>
				)}
				<DialogFooter>
					<Button
						variant="outline"
						disabled={restore.isPending}
						onClick={close}
					>
						{germanCopy("Close", "Schließen")}
					</Button>
					{canRestore && files.length > 0 && !preview.isError && (
						<Button disabled={disabled} onClick={() => restore.mutate(files)}>
							{restore.isPending
								? germanCopy("Restoring…", "Wird wiederhergestellt …")
								: germanCopy(
										`Restore folder (${files.length})`,
										`Ordner wiederherstellen (${files.length})`,
									)}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
